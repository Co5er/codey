//! Browser and pasted callbacks share one validated, single-use inbox.
//! Token endpoints, PKCE, nonce and target account remain owned by the session.
use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, ensure};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

use super::{
    LOGIN_TIMEOUT, MAX_CALLBACK_REQUEST_BYTES, query_params, read_request_head, request_target,
    siwc_client_id_from_callback, write_response,
};

pub(super) enum Flow {
    Codex,
    Siwc { client_id: Option<String> },
}

struct Rules {
    state: String,
    redirect: reqwest::Url,
    flow: Flow,
    deadline: Instant,
}

pub(super) struct Callback {
    params: HashMap<String, String>,
    socket: Option<TcpStream>,
}

pub(super) type Receiver = oneshot::Receiver<Callback>;

#[derive(Clone)]
pub(super) struct CallbackInput {
    rules: Arc<Rules>,
    sender: Arc<Mutex<Option<oneshot::Sender<Callback>>>>,
}

// Sessions may be inspected in diagnostics; never expose state or callback values.
impl fmt::Debug for CallbackInput {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CallbackInput")
            .finish_non_exhaustive()
    }
}

impl CallbackInput {
    pub(super) fn new(state: String, redirect: &str, flow: Flow) -> (Self, Receiver) {
        let (sender, receiver) = oneshot::channel();
        (
            Self {
                rules: Arc::new(Rules {
                    state,
                    redirect: reqwest::Url::parse(redirect).expect("static callback URL"),
                    flow,
                    deadline: Instant::now() + LOGIN_TIMEOUT,
                }),
                sender: Arc::new(Mutex::new(Some(sender))),
            },
            receiver,
        )
    }

    pub(super) fn submit_url(&self, raw: &str) -> Result<()> {
        let params = self.parse_url(raw)?;
        self.claim()?
            .send(Callback {
                params,
                socket: None,
            })
            .map_err(|_| anyhow::anyhow!("授权已结束，请重新开始"))?;
        Ok(())
    }

    pub(super) fn cancel(&self) {
        self.sender
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
    }

    fn claim(&self) -> Result<oneshot::Sender<Callback>> {
        ensure!(
            Instant::now() < self.rules.deadline,
            "授权已过期，请重新开始"
        );
        self.sender
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
            .context("回执已接收或授权已结束，请等待结果或重新开始")
    }

    fn parse_url(&self, raw: &str) -> Result<HashMap<String, String>> {
        ensure!(
            raw.len() <= MAX_CALLBACK_REQUEST_BYTES,
            "回执链接过长，请只粘贴地址栏中的完整链接"
        );
        let raw = raw.trim();
        ensure!(!raw.is_empty(), "请粘贴浏览器地址栏中的完整回执链接");
        ensure!(!raw.chars().any(char::is_control), "回执链接包含无效字符");
        let url = reqwest::Url::parse(raw)
            .map_err(|_| anyhow::anyhow!("回执链接格式无效，请复制完整地址"))?;
        let expected = &self.rules.redirect;
        ensure!(
            url.scheme() == expected.scheme()
                && url.host_str() == expected.host_str()
                && url.port_or_known_default() == expected.port_or_known_default()
                && url.path() == expected.path()
                && url.username().is_empty()
                && url.password().is_none()
                && url.fragment().is_none(),
            "回执地址与本次授权不一致，请粘贴本次浏览器返回的完整链接"
        );
        self.parse_query(url.query().unwrap_or_default())
    }

    fn parse_query(&self, query: &str) -> Result<HashMap<String, String>> {
        ensure!(query.len() <= MAX_CALLBACK_REQUEST_BYTES, "回执链接过长");
        let url = reqwest::Url::parse(&format!("http://localhost/?{query}"))
            .map_err(|_| anyhow::anyhow!("回执参数格式无效"))?;
        let mut seen = std::collections::HashSet::new();
        for (key, _) in url.query_pairs() {
            ensure!(
                seen.insert(key.into_owned()),
                "回执包含重复参数，请重新复制完整链接"
            );
        }
        let params = query_params(query);
        ensure!(
            params.get("state").map(String::as_str) == Some(self.rules.state.as_str()),
            "回执不属于本次授权，请使用当前窗口的授权链接重新授权"
        );
        let code = params.get("code").filter(|value| !value.trim().is_empty());
        let error = params.get("error").filter(|value| !value.trim().is_empty());
        ensure!(
            code.is_some() != error.is_some(),
            "回执需要有效授权码或明确的授权拒绝结果"
        );
        if error.is_none()
            && let Flow::Siwc { client_id } = &self.rules.flow
        {
            siwc_client_id_from_callback(
                client_id.as_deref(),
                params.get("client_id").map(String::as_str),
            )?;
        }
        Ok(params)
    }

    async fn listen(&self, listener: TcpListener) -> Result<()> {
        loop {
            let (mut socket, _) = listener.accept().await.context("接受授权回调连接失败")?;
            let request = match read_request_head(&mut socket).await {
                Ok(request) => request,
                Err(_) => continue,
            };
            let Some(target) = request_target(&request) else {
                let _ = write_response(&mut socket, 400, "Bad Request").await;
                continue;
            };
            let (path, query) = target.split_once('?').unwrap_or((target, ""));
            if path != self.rules.redirect.path() {
                let _ = write_response(&mut socket, 404, "Not Found").await;
                continue;
            }
            let accepted = self
                .parse_query(query)
                .and_then(|params| self.claim().map(|sender| (params, sender)));
            match accepted {
                Ok((params, sender)) => {
                    let _ = sender.send(Callback {
                        params,
                        socket: Some(socket),
                    });
                    return Ok(());
                }
                Err(error) => {
                    // Validation errors contain no callback or upstream values.
                    let _ = write_response(&mut socket, 400, &error.to_string()).await;
                }
            }
        }
    }

    pub(super) async fn complete<T, F, Fut>(
        &self,
        listener: Option<TcpListener>,
        mut receiver: Receiver,
        exchange: F,
    ) -> Result<T>
    where
        F: FnOnce(HashMap<String, String>) -> Fut,
        Fut: Future<Output = Result<T>>,
    {
        let received = if let Some(listener) = listener {
            tokio::select! {
                callback = &mut receiver => callback,
                result = self.listen(listener) => {
                    result?;
                    receiver.await
                }
            }
        } else {
            receiver.await
        };
        let Callback { params, mut socket } =
            received.map_err(|_| anyhow::anyhow!("授权已取消或已结束"))?;
        let denied = params
            .get("error")
            .is_some_and(|value| !value.trim().is_empty());
        let result = if denied {
            // Error descriptions can be attacker-controlled. Do not echo or log them.
            Err(anyhow::anyhow!("OpenAI 授权已拒绝或取消，请重新开始"))
        } else {
            exchange(params).await
        };
        if let Some(socket) = socket.as_mut() {
            let (status, message) = match &result {
                Ok(_) => (200, "授权成功，已回到 Codey，可关闭此页面。"),
                Err(_) if denied => (200, "授权已取消，请回到 Codey 查看。"),
                Err(_) => (500, "授权校验失败，请回到 Codey 查看错误。"),
            };
            let _ = tokio::time::timeout(
                Duration::from_secs(2),
                write_response(socket, status, message),
            )
            .await;
        }
        result
    }
}

pub(super) fn optional_listener(
    result: Result<TcpListener>,
) -> (Option<TcpListener>, Option<String>) {
    match result {
        Ok(listener) => (Some(listener), None),
        Err(_) => (
            None,
            Some("自动回调端口暂不可用；完成浏览器授权后，请在下方粘贴回执链接。".to_string()),
        ),
    }
}

#[cfg(test)]
mod tests;
