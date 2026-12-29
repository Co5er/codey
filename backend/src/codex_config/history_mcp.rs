use super::{RuntimeRouterEndpoint, Value, push_runtime_override_value};
use crate::sha2::{Digest, Sha256};

pub(crate) const CODEY_HISTORY_MCP_SERVER_ID: &str = "codey_history";
pub(super) const CODEY_HISTORY_MCP_NAMESPACE: &str = "mcp__codey_history";

pub(crate) fn bearer_token(router_token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"codey-history-mcp-auth-v1:");
    hasher.update(router_token.as_bytes());
    let digest = hasher.finalize();
    format!("{digest:x}")
}

pub(super) fn push_overrides(overrides: &mut Vec<String>, endpoint: &RuntimeRouterEndpoint) {
    let base = endpoint.base_url.trim_end_matches("/v1");
    for (field, value) in [
        ("url", Value::from(format!("{base}/mcp/history"))),
        (
            "http_headers.Authorization",
            Value::from(format!("Bearer {}", bearer_token(&endpoint.token))),
        ),
        ("startup_timeout_sec", Value::from(10)),
        ("tool_timeout_sec", Value::from(30)),
    ] {
        push_runtime_override_value(
            overrides,
            &format!("mcp_servers.{CODEY_HISTORY_MCP_SERVER_ID}.{field}"),
            &value,
        );
    }
}
