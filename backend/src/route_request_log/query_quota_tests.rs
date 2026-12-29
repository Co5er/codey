use std::path::Path;

use rusqlite::Connection;

use super::super::super::SQLITE_FILE_NAME;
use super::super::{DAY_MS, MAX_QUERY_FILTER_BYTES};
use super::{RouteRequestLogQuotaQuery, query_route_request_log_quota_usage};
use crate::config::RouteRequestLogBackend;

fn quota_query() -> RouteRequestLogQuotaQuery {
    RouteRequestLogQuotaQuery {
        from_unix_ms: 100,
        to_unix_ms: 300,
        provider: None,
        official_account_id: None,
    }
}

// Deliberately omit headers, errors, timings and the upstream authority:
// quota queries must only project billing dimensions and tolerate old schemas.
fn quota_database(root: &Path) -> Connection {
    let connection = Connection::open(root.join(SQLITE_FILE_NAME)).unwrap();
    connection
        .execute_batch(
            "CREATE TABLE route_request_logs (
                request_id TEXT PRIMARY KEY, timestamp_unix_ms INTEGER NOT NULL,
                provider TEXT, provider_name TEXT, official_account_id TEXT,
                model TEXT, requested_model TEXT NOT NULL DEFAULT '',
                service_tier TEXT, requested_service_tier TEXT,
                input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
                cached_input_tokens INTEGER, cache_creation_input_tokens INTEGER
            );
            CREATE INDEX quota_time ON route_request_logs(timestamp_unix_ms DESC, request_id DESC);",
        )
        .unwrap();
    connection
}

fn query(root: &Path, query: RouteRequestLogQuotaQuery) -> super::RouteRequestLogQuotaUsage {
    query_route_request_log_quota_usage(root, RouteRequestLogBackend::Sqlite, query).unwrap()
}

#[test]
fn quota_usage_streams_compact_groups_with_exact_account_and_range_filters() {
    let directory = tempfile::tempdir().unwrap();
    let connection = quota_database(directory.path());
    for index in 0..150 {
        connection
            .execute(
                "INSERT INTO route_request_logs (request_id,timestamp_unix_ms,provider,official_account_id,model,
                 input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_creation_input_tokens)
                 VALUES (?,200,'provider-a','account-a',' model ',100,10,110,30,40)",
                [format!("request-{index}")],
            )
            .unwrap();
    }
    connection
        .execute_batch(
            "INSERT INTO route_request_logs (request_id,timestamp_unix_ms,provider,official_account_id,model) VALUES
             ('before',99,'provider-a','account-a','excluded'),
             ('first',100,'provider-a','account-a','model'),
             ('last',299,'provider-a','account-a','MODEL'),
             ('after',300,'provider-a','account-a','excluded'),
             ('other-account',200,'provider-a','account-b','excluded'),
             ('case-account',200,'provider-a','ACCOUNT-A','excluded'),
             ('unassigned',200,'provider-a',NULL,'history'),
             ('empty-account',200,'provider-a','','history');
             INSERT INTO route_request_logs(request_id,timestamp_unix_ms,provider,provider_name,official_account_id,model)
             VALUES ('name-only',200,'other','provider-a','account-a','excluded');",
        )
        .unwrap();
    let filtered = RouteRequestLogQuotaQuery {
        provider: Some("PROVIDER-A".into()),
        official_account_id: Some("account-a".into()),
        ..quota_query()
    };
    let result = query(directory.path(), filtered.clone());
    assert_eq!(result.total_calls, 152);
    assert_eq!(result.groups.len(), 1);
    let group = &result.groups[0];
    assert_eq!(group.model, "MODEL");
    assert_eq!(group.calls, 152);
    assert_eq!(group.input_tokens, 15_000);
    assert_eq!(group.total_tokens, 16_500);
    assert_eq!(group.cached_input_tokens, 4_500);
    assert_eq!(group.cache_creation_input_tokens, 6_000);
    assert_eq!(group.missing_usage, 2);
    assert!(!group.public_api);
    let encoded = serde_json::to_value(&result).unwrap();
    assert_eq!(encoded["totalCalls"], 152);
    assert!(encoded.get("items").is_none());
    assert!(encoded["groups"][0].get("requestId").is_none());
    assert!(encoded["groups"][0].get("inputTokens").is_some());
    assert_eq!(encoded["groups"][0]["publicApi"], false);
    let injected = query(
        directory.path(),
        RouteRequestLogQuotaQuery {
            provider: Some("' OR 1=1 --".into()),
            ..filtered
        },
    );
    assert_eq!(injected.total_calls, 0);
}

#[test]
fn quota_usage_clamps_per_request_and_preserves_missing_and_negative_usage() {
    let directory = tempfile::tempdir().unwrap();
    let connection = quota_database(directory.path());
    connection
        .execute_batch(
            "INSERT INTO route_request_logs(request_id,timestamp_unix_ms,model,input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_creation_input_tokens) VALUES
             ('read-cap',200,'model',10,2,12,99,99),
             ('write-cap',200,'model',10,2,12,3,99),
             ('missing',200,'model',NULL,NULL,NULL,5,NULL),
             ('negative',200,'model',-10,-2,-12,-9,-9),
             ('zero',200,'model',0,0,0,0,0);",
        )
        .unwrap();
    let result = query(directory.path(), quota_query());
    let group = &result.groups[0];
    assert_eq!(group.calls, 5);
    assert_eq!(group.input_tokens, 20);
    assert_eq!(group.output_tokens, 4);
    assert_eq!(group.total_tokens, 24);
    assert_eq!(group.cached_input_tokens, 13);
    assert_eq!(group.cache_creation_input_tokens, 7);
    assert_eq!(group.missing_usage, 1);
}

#[test]
fn quota_usage_keeps_per_request_long_context_and_unknown_tier_dimensions() {
    let directory = tempfile::tempdir().unwrap();
    let connection = quota_database(directory.path());
    connection
        .execute_batch(
            "INSERT INTO route_request_logs(request_id,timestamp_unix_ms,model,requested_model,service_tier,requested_service_tier,input_tokens) VALUES
             ('normal',200,' model ','ignored',' mystery ',' auto ',272000),
             ('long',200,'MODEL','ignored',' mystery ',' auto ',272001),
             ('requested',200,'  ',' fallback ','','priority',1),
             ('unknown',200,NULL,' ',NULL,NULL,1),
             ('exact-tier',200,'model','ignored','MYSTERY','auto',1);",
        )
        .unwrap();
    let result = query(directory.path(), quota_query());
    assert_eq!(result.total_calls, 5);
    assert_eq!(result.groups.len(), 5);
    let long = result
        .groups
        .iter()
        .find(|group| group.long_context)
        .unwrap();
    assert_eq!(long.calls, 1);
    assert_eq!(long.input_tokens, 272_001);
    assert_eq!(long.service_tier.as_deref(), Some("mystery"));
    assert_eq!(long.requested_service_tier.as_deref(), Some("auto"));
    assert!(
        result
            .groups
            .iter()
            .any(|group| !group.long_context && group.input_tokens == 272_000)
    );
    assert!(result.groups.iter().any(|group| group.model == "fallback"
        && group.service_tier.as_deref() == Some("")
        && group.requested_service_tier.as_deref() == Some("priority")));
    assert!(result.groups.iter().any(|group| group.model == "未知模型"));
    assert!(
        result
            .groups
            .iter()
            .any(|group| group.service_tier.as_deref() == Some("MYSTERY"))
    );
}

#[test]
fn quota_usage_marks_public_api_upstreams_and_derives_missing_totals() {
    let directory = tempfile::tempdir().unwrap();
    let connection = quota_database(directory.path());
    connection
        .execute_batch(
            "ALTER TABLE route_request_logs ADD COLUMN upstream_authority TEXT;
             INSERT INTO route_request_logs(request_id,timestamp_unix_ms,model,requested_service_tier,service_tier,upstream_authority,input_tokens,output_tokens,total_tokens) VALUES
             ('public',200,'model','priority','default','api.openai.com',10,1,11),
             ('regional',200,'model','priority','default','EU.API.OPENAI.COM:443',10,1,NULL),
             ('backend',200,'model','priority','default','chatgpt.com',10,1,11),
             ('unknown-upstream',200,'model','priority','default',NULL,10,1,11),
             ('lookalike',200,'model','priority','default','api.openai.com.example',10,1,11);",
        )
        .unwrap();
    let result = query(directory.path(), quota_query());
    assert_eq!(result.total_calls, 5);
    assert_eq!(result.groups.len(), 2);
    let public = result.groups.iter().find(|group| group.public_api).unwrap();
    assert_eq!(public.calls, 2);
    // total_tokens 缺失但输入输出都有记录时按两者之和补足。
    assert_eq!(public.total_tokens, 22);
    let private = result
        .groups
        .iter()
        .find(|group| !group.public_api)
        .unwrap();
    assert_eq!(private.calls, 3);
    assert_eq!(private.requested_service_tier.as_deref(), Some("priority"));
    assert_eq!(private.service_tier.as_deref(), Some("default"));
}

#[test]
fn quota_usage_supports_legacy_optional_columns_without_account_leakage() {
    let directory = tempfile::tempdir().unwrap();
    let connection = quota_database(directory.path());
    connection
        .execute_batch(
            "ALTER TABLE route_request_logs DROP COLUMN service_tier;
             ALTER TABLE route_request_logs DROP COLUMN requested_service_tier;
             ALTER TABLE route_request_logs DROP COLUMN official_account_id;
             INSERT INTO route_request_logs(request_id,timestamp_unix_ms,provider,requested_model) VALUES ('old',200,'provider-a','legacy');",
        )
        .unwrap();
    let account = query(
        directory.path(),
        RouteRequestLogQuotaQuery {
            official_account_id: Some("account-a".into()),
            ..quota_query()
        },
    );
    assert_eq!(account.total_calls, 0);
    let provider = query(
        directory.path(),
        RouteRequestLogQuotaQuery {
            provider: Some("provider-a".into()),
            ..quota_query()
        },
    );
    assert_eq!(provider.total_calls, 1);
    assert_eq!(provider.groups[0].model, "legacy");
    assert!(provider.groups[0].service_tier.is_none());
    assert!(provider.groups[0].requested_service_tier.is_none());
    assert!(!provider.groups[0].public_api);
    assert_eq!(provider.groups[0].missing_usage, 1);
}

#[test]
fn quota_usage_validates_queries_and_distinguishes_empty_from_unavailable() {
    let directory = tempfile::tempdir().unwrap();
    let missing = query(directory.path(), quota_query());
    assert!(missing.queryable);
    assert_eq!(missing.total_calls, 0);
    assert!(missing.reason.is_none());
    assert!(!directory.path().join(SQLITE_FILE_NAME).exists());
    let unavailable = query_route_request_log_quota_usage(
        directory.path(),
        RouteRequestLogBackend::Ndjson,
        quota_query(),
    )
    .unwrap();
    assert!(!unavailable.queryable);
    assert_eq!(unavailable.reason, Some("ndjson_not_queryable"));
    for invalid in [
        RouteRequestLogQuotaQuery {
            from_unix_ms: 300,
            ..quota_query()
        },
        RouteRequestLogQuotaQuery {
            to_unix_ms: 0,
            ..quota_query()
        },
        RouteRequestLogQuotaQuery {
            to_unix_ms: 367 * DAY_MS,
            ..quota_query()
        },
        RouteRequestLogQuotaQuery {
            to_unix_ms: u64::MAX,
            ..quota_query()
        },
        RouteRequestLogQuotaQuery {
            provider: Some("x".repeat(MAX_QUERY_FILTER_BYTES + 1)),
            ..quota_query()
        },
    ] {
        assert!(
            query_route_request_log_quota_usage(
                directory.path(),
                RouteRequestLogBackend::Sqlite,
                invalid
            )
            .is_err()
        );
    }
    for json in [
        r#"{"toUnixMs":300}"#,
        r#"{"fromUnixMs":100,"toUnixMs":300,"page":1}"#,
        r#"{"fromUnixMs":100,"toUnixMs":300,"unassignedOnly":true}"#,
        r#"{"fromUnixMs":-1,"toUnixMs":300}"#,
    ] {
        assert!(serde_json::from_str::<RouteRequestLogQuotaQuery>(json).is_err());
    }
}

#[test]
fn quota_usage_includes_opening_request_by_completion_time_and_excludes_zero_content_failures_from_missing_usage()
 {
    let directory = tempfile::tempdir().unwrap();
    let connection = quota_database(directory.path());
    connection
        .execute_batch(
            "ALTER TABLE route_request_logs ADD COLUMN total_duration_ms INTEGER;
             ALTER TABLE route_request_logs ADD COLUMN status TEXT;
             ALTER TABLE route_request_logs ADD COLUMN downstream_first_content_ms INTEGER;
             INSERT INTO route_request_logs(
                 request_id,timestamp_unix_ms,total_duration_ms,provider,official_account_id,model,
                 status,downstream_first_content_ms,input_tokens,output_tokens,total_tokens
             ) VALUES
             -- Finished well before the 5h window started (excluded).
             ('prev-window', 1000000, 15000, 'p', 'acct-1', 'gpt-6.2-astra', 'succeeded', 1000, 500, 50, 550),
             -- Started 22.5s before nominal window start (1_100_000), finished right at 1_099_900 (within 10s skew -> included).
             ('opening-turn', 1077400, 22500, 'p', 'acct-1', 'gpt-6.2-astra', 'succeeded', 8000, 320000, 400, 320400),
             -- Regular request inside window.
             ('inside-turn', 1105000, 12000, 'p', 'acct-1', 'gpt-6.2-astra', 'succeeded', 6000, 321000, 100, 321100),
             -- Rejected 429 / SIWC limit before any content -> does NOT inflate missing_usage.
             ('rejected-429', 1120000, 5000, 'p', 'acct-1', 'gpt-6.2-astra', 'failed', NULL, NULL, NULL, NULL),
             -- Mid-stream failure after content started -> DOES count as missing_usage.
             ('midstream-fail', 1130000, 9000, 'p', 'acct-1', 'gpt-6.2-astra', 'failed', 3000, NULL, NULL, NULL),
             -- Cancelled request without usage -> DOES count as missing_usage.
             ('cancelled-turn', 1140000, 4000, 'p', 'acct-1', 'gpt-6.2-astra', 'cancelled', NULL, NULL, NULL, NULL),
             -- Succeeded request missing upstream usage -> DOES count as missing_usage.
             ('succeeded-no-usage', 1150000, 3000, 'p', 'acct-1', 'gpt-6.2-astra', 'succeeded', 1200, NULL, NULL, NULL);",
        )
        .unwrap();
    let result = query(
        directory.path(),
        RouteRequestLogQuotaQuery {
            from_unix_ms: 1_100_000,
            to_unix_ms: 1_200_000,
            provider: None,
            official_account_id: Some("acct-1".into()),
        },
    );
    assert_eq!(result.total_calls, 6);
    assert_eq!(result.groups.len(), 2);
    let long = result
        .groups
        .iter()
        .find(|group| group.long_context)
        .unwrap();
    assert_eq!((long.calls, long.missing_usage), (2, 0));
    assert_eq!(long.input_tokens, 641_000);
    assert_eq!(long.output_tokens, 500);
    assert_eq!(long.total_tokens, 641_500);

    let short = result
        .groups
        .iter()
        .find(|group| !group.long_context)
        .unwrap();
    // All four have unknown token counts. Only the early rejection has no missing usage.
    assert_eq!((short.calls, short.missing_usage), (4, 3));
    assert_eq!(
        (short.input_tokens, short.output_tokens, short.total_tokens),
        (0, 0, 0)
    );
}
