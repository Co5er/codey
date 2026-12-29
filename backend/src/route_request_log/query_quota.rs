//! 额度窗口用量汇总：只投影计费维度，按模型、档位、长上下文和上游类型聚合，
//! 不读取完整请求记录，也不在后端计价。

use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::super::{RouteRequestLogQuery, SQLITE_FILE_NAME};
use super::{open_query_connection, row_optional_u64, sqlite_query_filters, to_i64};
use crate::config::RouteRequestLogBackend;
use crate::sqlite_util::table_columns;
use rusqlite::types::Value as SqlValue;

#[path = "quota_native.rs"]
mod native;
pub(crate) use native::query_native_quota_usage;

/// OpenAI 按单次请求输入是否超过 272K token 区分长上下文价格。
const LONG_CONTEXT_INPUT_TOKENS: u64 = 272_000;
/// 索引回溯上限：覆盖单次长耗时请求（发起于窗口起点之前、完成于窗口内）同时避免全表扫描。
const MAX_WINDOW_DURATION_LOOKBACK_MS: u64 = 15 * 60_000;
/// OpenAI `resets_at` 为整秒且常见 ±5 秒抖动；按完成时间归属官方账号窗口时留出小幅时钟容差。
const WINDOW_START_SKEW_MS: u64 = 10_000;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RouteRequestLogQuotaQuery {
    pub from_unix_ms: u64,
    pub to_unix_ms: u64,
    pub provider: Option<String>,
    pub official_account_id: Option<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RouteRequestLogQuotaGroup {
    pub model: String,
    pub service_tier: Option<String>,
    pub requested_service_tier: Option<String>,
    pub long_context: bool,
    /// 上游是 OpenAI 公开 API。官方直连发送前会删除请求档位，此时响应档位才是实际档位。
    pub public_api: bool,
    pub calls: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    /// 缓存读取与写入都是输入的一部分，逐条请求截断到输入以内后再累加。
    pub cached_input_tokens: u64,
    pub cache_creation_input_tokens: u64,
    pub missing_usage: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RouteRequestLogQuotaUsage {
    pub queryable: bool,
    pub reason: Option<&'static str>,
    pub groups: Vec<RouteRequestLogQuotaGroup>,
    pub total_calls: u64,
}

pub(crate) fn query_route_request_log_quota_usage(
    root: &Path,
    backend: RouteRequestLogBackend,
    query: RouteRequestLogQuotaQuery,
) -> anyhow::Result<RouteRequestLogQuotaUsage> {
    let query = RouteRequestLogQuery {
        from_unix_ms: Some(query.from_unix_ms),
        to_unix_ms: Some(query.to_unix_ms),
        provider: query.provider,
        official_account_id: query.official_account_id,
        cursor_mode: true,
        ..Default::default()
    }
    .normalize()?;
    let queryable = backend == RouteRequestLogBackend::Sqlite;
    let mut result = RouteRequestLogQuotaUsage {
        queryable,
        reason: (!queryable).then_some("ndjson_not_queryable"),
        groups: Vec::new(),
        total_calls: 0,
    };
    let path = root.join(SQLITE_FILE_NAME);
    if !queryable || !path.is_file() {
        return Ok(result);
    }
    let mut connection = open_query_connection(&path)?;
    let transaction = connection.transaction()?;
    let columns = table_columns(&transaction, "route_request_logs")?;
    let has_account = columns.contains("official_account_id");
    // 旧库无法证明记录属于哪个账号，宁可返回空结果也不混入其他账号。
    if query.official_account_id.is_some() && !has_account {
        return Ok(result);
    }
    let has_duration = columns.contains("total_duration_ms");
    let has_status = columns.contains("status");
    let has_downstream_content = columns.contains("downstream_first_content_ms");
    let (filter, values) = if has_duration {
        quota_duration_filters(&query, has_account)
    } else {
        sqlite_query_filters(&query, has_account)
    };
    let tiers = if columns.contains("service_tier") && columns.contains("requested_service_tier") {
        "service_tier, requested_service_tier"
    } else {
        "NULL, NULL"
    };
    let authority = if columns.contains("upstream_authority") {
        "upstream_authority"
    } else {
        "NULL"
    };
    let status_column = if has_status { "status" } else { "NULL" };
    let content_column = if has_downstream_content {
        "downstream_first_content_ms"
    } else {
        "NULL"
    };
    // 按时间倒序读取，分组名称保留最近一次的模型写法；不物化原始记录或分页。
    let sql = format!(
        "SELECT model, requested_model, {tiers}, {authority}, input_tokens, output_tokens,
            total_tokens, cached_input_tokens, cache_creation_input_tokens,
            {status_column}, {content_column}
         FROM route_request_logs{filter}
         ORDER BY timestamp_unix_ms DESC, request_id DESC"
    );
    let mut statement = transaction.prepare(&sql)?;
    let mut rows = statement.query(rusqlite::params_from_iter(values.iter()))?;
    let mut indices = HashMap::new();
    while let Some(row) = rows.next()? {
        let model: Option<String> = row.get(0)?;
        let requested: String = row.get(1)?;
        let model = model
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .or_else(|| (!requested.trim().is_empty()).then(|| requested.trim()))
            .unwrap_or("未知模型");
        let service_tier = row
            .get::<_, Option<String>>(2)?
            .map(|tier| tier.trim().to_owned());
        let requested_service_tier = row
            .get::<_, Option<String>>(3)?
            .map(|tier| tier.trim().to_owned());
        let public_api = is_public_openai_api(row.get::<_, Option<String>>(4)?.as_deref());
        let input = row_optional_u64(row, 5)?;
        let output = row_optional_u64(row, 6)?;
        let total = row_optional_u64(row, 7)?.or_else(|| Some(input?.saturating_add(output?)));
        let cached = row_optional_u64(row, 8)?.unwrap_or_default();
        let writes = row_optional_u64(row, 9)?.unwrap_or_default();
        let status: Option<String> = row.get(10)?;
        let downstream_first_content_ms = row_optional_u64(row, 11)?;
        let input_tokens = input.unwrap_or_default();
        let long_context = input_tokens > LONG_CONTEXT_INPUT_TOKENS;
        // 请求在产生任何内容前就失败（如 429 额度耗尽、参数/模型拒绝）不会计费，
        // 不应计入 missing_usage 导致前端把整个窗口标成 `≥`。
        let failed_before_content = status
            .as_deref()
            .is_some_and(|value| value.eq_ignore_ascii_case("failed"))
            && input.is_none()
            && output.is_none()
            && downstream_first_content_ms.is_none();
        let missing_usage =
            u64::from((input.is_none() || output.is_none()) && !failed_before_content);
        let key = (
            model.to_lowercase(),
            service_tier.clone(),
            requested_service_tier.clone(),
            long_context,
            public_api,
        );
        let index = *indices.entry(key).or_insert_with(|| {
            result.groups.push(RouteRequestLogQuotaGroup {
                model: model.to_owned(),
                service_tier,
                requested_service_tier,
                long_context,
                public_api,
                ..Default::default()
            });
            result.groups.len() - 1
        });
        let group = &mut result.groups[index];
        let billed_cached = input_tokens.min(cached);
        let billed_writes = (input_tokens - billed_cached).min(writes);
        for (sum, value) in [
            (&mut group.calls, 1),
            (&mut group.input_tokens, input_tokens),
            (&mut group.output_tokens, output.unwrap_or_default()),
            (&mut group.total_tokens, total.unwrap_or_default()),
            (&mut group.cached_input_tokens, billed_cached),
            (&mut group.cache_creation_input_tokens, billed_writes),
            (&mut group.missing_usage, missing_usage),
        ] {
            *sum = sum.saturating_add(value);
        }
        result.total_calls = result.total_calls.saturating_add(1);
    }
    drop(rows);
    drop(statement);
    transaction.commit()?;
    Ok(result)
}

/// 带 `total_duration_ms` 列的库按请求完成时间归属窗口起点：OpenAI 滚动窗口往往在首笔
/// 请求完成计费时开启，若只按发起时间过滤会把开启窗口的第一笔大请求切掉。
fn quota_duration_filters(
    query: &RouteRequestLogQuery,
    has_official_account_column: bool,
) -> (String, Vec<SqlValue>) {
    let mut clauses: Vec<String> = Vec::new();
    let mut values = Vec::new();
    if let (Some(from), Some(to)) = (query.from_unix_ms, query.to_unix_ms) {
        let skew = if query.official_account_id.is_some() {
            WINDOW_START_SKEW_MS
        } else {
            0
        };
        let effective_from = from.saturating_sub(skew);
        let index_from = effective_from.saturating_sub(MAX_WINDOW_DURATION_LOOKBACK_MS);
        clauses.push(format!(
            "timestamp_unix_ms >= ? AND timestamp_unix_ms < ? AND \
             (timestamp_unix_ms + MIN(MAX(0, COALESCE(total_duration_ms, 0)), {MAX_WINDOW_DURATION_LOOKBACK_MS})) >= ?"
        ));
        values.extend([
            SqlValue::Integer(to_i64(index_from)),
            SqlValue::Integer(to_i64(to)),
            SqlValue::Integer(to_i64(effective_from)),
        ]);
    }
    if let Some(provider) = &query.provider {
        clauses.push("provider = ? COLLATE NOCASE".into());
        values.push(SqlValue::Text(provider.clone()));
    }
    if let Some(account_id) = &query.official_account_id {
        if has_official_account_column {
            clauses.push("official_account_id = ?".into());
            values.push(SqlValue::Text(account_id.clone()));
        } else {
            clauses.push("1 = 0".into());
        }
    }
    if clauses.is_empty() {
        (String::new(), values)
    } else {
        (format!(" WHERE {}", clauses.join(" AND ")), values)
    }
}

/// api.openai.com 及其区域端点回显实际处理档位；ChatGPT 后端对 Fast 请求仍回显
/// default，只能以发出的请求档位为准。
fn is_public_openai_api(authority: Option<&str>) -> bool {
    let Some(authority) = authority else {
        return false;
    };
    let host = authority
        .trim()
        .rsplit_once('@')
        .map_or(authority.trim(), |(_, host)| host);
    let host = host
        .split(':')
        .next()
        .unwrap_or_default()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    host == "api.openai.com" || host.ends_with(".api.openai.com")
}

#[cfg(test)]
#[path = "query_quota_tests.rs"]
mod tests;
