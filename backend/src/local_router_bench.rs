//! Opt-in loopback measurements; no provider account or persisted configuration.
use super::*;

fn sse(event: Value) -> String {
    format!("data: {event}\n\n")
}

fn fixture(protocol: &str) -> (String, String) {
    match protocol {
        UPSTREAM_PROTOCOL_OPENAI_CHAT_COMPLETIONS => (
            sse(json!({"choices":[{"index":0,"delta":{"content":"hello"}}]})),
            sse(
                json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],
                "usage":{"prompt_tokens":4,"completion_tokens":1,"total_tokens":5}}),
            ) + "data: [DONE]\n\n",
        ),
        UPSTREAM_PROTOCOL_ANTHROPIC_MESSAGES => (
            sse(
                json!({"type":"message_start","message":{"id":"msg-bench","model":"bench-model",
                "role":"assistant","content":[],"usage":{"input_tokens":4}}}),
            ) + &sse(
                json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
            ) + &sse(
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}),
            ),
            sse(json!({"type":"content_block_stop","index":0}))
                + &sse(
                    json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
                )
                + &sse(json!({"type":"message_stop"})),
        ),
        _ => (
            sse(json!({"type":"response.output_text.delta","delta":"hello"})),
            sse(
                json!({"type":"response.completed","response":{"id":"resp-bench","status":"completed",
                "output":[],"usage":{"input_tokens":4,"output_tokens":1,"total_tokens":5}}}),
            ),
        ),
    }
}

#[cfg(unix)]
pub(super) fn resources() -> (f64, f64) {
    // getrusage reports this process, including the mock upstream and client.
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::uninit();
    let usage = unsafe {
        assert_eq!(libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()), 0);
        usage.assume_init()
    };
    let cpu_ms = (usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) as f64 * 1000.0
        + (usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) as f64 / 1000.0;
    let rss_bytes = usage.ru_maxrss as f64
        * if cfg!(target_os = "macos") {
            1.0
        } else {
            1024.0
        };
    (cpu_ms, rss_bytes / (1024.0 * 1024.0))
}

#[cfg(windows)]
pub(super) fn resources() -> (f64, f64) {
    use windows::Win32::Foundation::{FILETIME, HANDLE};
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

    // PROCESS_MEMORY_COUNTERS from psapi.h. The existing windows features omit Psapi.
    #[repr(C)]
    #[derive(Default)]
    struct MemoryCounters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn K32GetProcessMemoryInfo(process: HANDLE, counters: *mut MemoryCounters, cb: u32) -> i32;
    }
    fn ticks(value: FILETIME) -> u64 {
        (u64::from(value.dwHighDateTime) << 32) | u64::from(value.dwLowDateTime)
    }
    let mut times = [FILETIME::default(); 4];
    let [created, exited, kernel, user] = &mut times;
    let mut counters = MemoryCounters {
        cb: size_of::<MemoryCounters>() as u32,
        ..Default::default()
    };
    unsafe {
        let process = GetCurrentProcess();
        GetProcessTimes(process, created, exited, kernel, user).expect("process CPU time");
        assert_ne!(
            K32GetProcessMemoryInfo(process, &mut counters, counters.cb),
            0
        );
    }
    (
        (ticks(*kernel) + ticks(*user)) as f64 / 10_000.0,
        counters.peak_working_set_size as f64 / 1_048_576.0,
    )
}

#[cfg(not(any(unix, windows)))]
pub(super) fn resources() -> (f64, f64) {
    (f64::NAN, f64::NAN)
}

#[test]
fn process_resources_are_finite() {
    let (cpu_before, rss_before) = resources();
    assert!(cpu_before.is_finite() && cpu_before >= 0.0);
    assert!(rss_before.is_finite() && rss_before > 0.0);
    // Touch a 16 MiB buffer to confirm peak RSS reads a real memory counter field.
    let mut scratch = vec![1u8; 16 * 1024 * 1024];
    for chunk in scratch.chunks_mut(4096) {
        chunk[0] = chunk[0].wrapping_add(1);
    }
    std::hint::black_box(&scratch);
    let (cpu_after, rss_after) = resources();
    assert!(cpu_after.is_finite() && cpu_after >= cpu_before);
    assert!(rss_after.is_finite() && rss_after >= 16.0 && rss_after >= rss_before);
}

// Check the opt-in fixture paths before LocalRouter can load a token, catalog or login.
fn fixture_directory() -> Result<PathBuf> {
    let home =
        std::fs::canonicalize(std::env::var_os("CODEX_HOME").context("missing fixture home")?)?;
    let state = std::fs::canonicalize(
        std::env::var_os("CODEY_APP_STATE_DIR").context("missing fixture state")?,
    )?;
    let temp = std::fs::canonicalize(std::env::temp_dir())?;
    let parent = home.parent().context("invalid fixture home")?;
    anyhow::ensure!(
        parent != temp
            && parent.starts_with(&temp)
            && state.parent() == Some(parent)
            && home.file_name() == Some("codex".as_ref())
            && state.file_name() == Some("state".as_ref()),
        "expected isolated benchmark directories"
    );
    Ok(parent.to_owned())
}

// The official control uses the native compact endpoint on loopback. Keep the canonical
// Responses identity for the account-switch check. A regular HTTPS fallback fails locally.
fn isolate_official_transports(
    router: &LocalRouter,
    config: &CodeyConfig,
    directory: &Path,
) -> Result<()> {
    let mut snapshot = router.snapshot.write().unwrap();
    for profile in config
        .profiles
        .iter()
        .filter(|profile| profile.official_account)
    {
        let route = Arc::make_mut(
            Arc::make_mut(&mut snapshot)
                .routes
                .get_mut(profile.provider_id())
                .context("missing official fixture route")?,
        );
        let url = reqwest::Url::parse(&profile.base_url)?;
        let path = directory.join(format!(
            "fixture-account-{}.json",
            url.port().context("missing mock port")?
        ));
        let account = profile
            .official_account_id
            .as_deref()
            .context("missing fixture account")?;
        std::fs::write(
            &path,
            serde_json::to_vec(&json!({"auth_mode":"chatgpt","tokens":{
            "access_token":format!("fixture-{account}"),"account_id":account}}))?,
        )?;
        route.official_auth = Some(OfficialRouteAuth {
            account_id: account.into(),
            email: None,
            record_path: path.clone(),
            path,
            siwc_path: None,
            accepts_incoming_authorization: false,
        });
        route.upstream_url = Ok(format!(
            "{}/responses",
            crate::codex_config::CHATGPT_CODEX_BASE_URL
        ));
        route.upstream_proxy = Some(url.origin().ascii_serialization());
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "standalone gateway controlled by the isolated benchmark driver"]
async fn isolated_router_server() -> Result<()> {
    use std::io::{BufRead, Write};
    let directory = fixture_directory()?;
    let path = std::fs::canonicalize(
        std::env::var_os("CODEY_BENCH_ROUTER_CONFIG").context("missing fixture config")?,
    )?;
    anyhow::ensure!(
        path.parent() == Some(directory.as_path()),
        "invalid fixture config location"
    );
    let config: CodeyConfig = serde_json::from_slice(&std::fs::read(path)?)?;
    let config = config.normalize();
    for profile in &config.profiles {
        let url = reqwest::Url::parse(&profile.base_url)?;
        anyhow::ensure!(
            url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port().is_some()
                && profile.upstream_proxy.is_empty()
                && !profile.official_siwc
                && profile.plugin_owner_id.is_none(),
            "expected a loopback fixture"
        );
    }
    // Reserve an ephemeral loopback endpoint on the first launch. A live Codex session
    // keeps its provider URL across a gateway-only restart, including TCP TIME_WAIT.
    let port: u16 = std::env::var("CODEY_BENCH_ROUTER_PORT")?.parse()?;
    let socket = tokio::net::TcpSocket::new_v4()?;
    socket.set_reuseaddr(true)?;
    socket.bind((std::net::Ipv4Addr::LOCALHOST, port).into())?;
    let router = LocalRouter::start_with_bound_listener(
        &config,
        Arc::new(RouteRequestLogController::new()),
        Arc::default(),
        socket.listen(128)?,
    )
    .await?;
    isolate_official_transports(&router, &config, &directory)?;
    let endpoint = router.endpoint();
    let instance_id = format!(
        "{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    println!(
        "\nROUTER_READY {}",
        json!({"pid":std::process::id(),"instanceId":instance_id,"baseUrl":endpoint.base_url,"token":endpoint.token})
    );
    std::io::stdout().flush()?;
    // libtest runs this future on its own thread; both Tokio workers remain available to the gateway.
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let parsed: Result<Value, _> = serde_json::from_str(&line);
        let (op, result) = match parsed {
            Ok(request) => {
                let payload = &request["payload"];
                let op = request["op"].as_str().unwrap_or_default().to_string();
                let res = match op.as_str() {
                    "stop" => Ok(Value::Null),
                    "portable_compaction" => router.portable_compaction(
                        request["operation"].as_str().unwrap_or_default(),
                        payload,
                    ),
                    "interrupt_portable_compaction" => {
                        router.interrupt_portable_compaction(payload).await
                    }
                    "clear_history_mapping" => match router.portable_history_cache.upgrade() {
                        Some(cache) => {
                            cache.lock().unwrap().clear();
                            Ok(Value::Null)
                        }
                        None => Err(anyhow::anyhow!("missing history cache")),
                    },
                    _ => Err(anyhow::anyhow!("unknown control operation")),
                };
                (op, res)
            }
            Err(error) => (String::new(), Err(anyhow::anyhow!(error))),
        };
        let reply = match result {
            Ok(value) => json!({"ok":true,"value":value}),
            Err(_) => json!({"ok":false,"error":"control_rejected"}),
        };
        println!("ROUTER_CTRL {reply}");
        std::io::stdout().flush()?;
        if op == "stop" {
            break;
        }
    }
    router.stop().await
}

pub(super) fn percentile(values: &mut [f64], percent: usize) -> f64 {
    values.sort_by(f64::total_cmp);
    values[(values.len() * percent).div_ceil(100).saturating_sub(1)]
}

async fn measure_request(
    client: &reqwest::Client,
    endpoint: &RuntimeRouterEndpoint,
    streaming: bool,
) -> Result<(f64, f64)> {
    let body = json!({"model":"bench-model","input":[
        {"role":"user","content":"earlier"},
        {"role":"assistant","content":"previous answer"},
        {"role":"user","content":"hello"}],"stream":streaming});
    let [_, first, _, eof] = measure_body(client, endpoint, &body, Instant::now()).await?;
    Ok((first, eof))
}

async fn measure_body_bytes(
    client: &reqwest::Client,
    endpoint: &RuntimeRouterEndpoint,
    body_bytes: Vec<u8>,
    streaming: bool,
    start: Instant,
) -> Result<[f64; 4]> {
    let elapsed = || start.elapsed().as_secs_f64() * 1000.0;
    let mut response = client
        .post(format!("{}/responses", endpoint.base_url))
        .bearer_auth(&endpoint.token)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body_bytes)
        .send()
        .await?
        .error_for_status()?;
    let ttfb = elapsed();
    let mut buffer = Vec::new();
    let mut first_content = None;
    let mut terminal = None;
    let mut cursor = SseCursor::default();
    while let Some(chunk) = response.chunk().await? {
        buffer.extend_from_slice(&chunk);
        if streaming {
            while let Some(frame) = take_next_sse_frame(&buffer, &mut cursor) {
                let Some(data) = sse_frame_data(frame)? else {
                    continue;
                };
                let event: Value = serde_json::from_str(&data)?;
                if event["type"] == "response.output_text.delta" && event["delta"] == "hello" {
                    first_content.get_or_insert_with(elapsed);
                }
                if event["type"] == "response.completed" {
                    terminal.get_or_insert_with(elapsed);
                }
            }
        }
    }
    let total = elapsed();
    if !streaming {
        let response: Value = serde_json::from_slice(&buffer)?;
        anyhow::ensure!(response["output_text"] == "hello");
        terminal = (response["status"] == "completed").then_some(total);
        first_content = Some(total);
    }
    Ok([
        ttfb,
        first_content.context("missing text delta")?,
        terminal.context("missing completed event")?,
        total,
    ])
}

async fn measure_body(
    client: &reqwest::Client,
    endpoint: &RuntimeRouterEndpoint,
    body: &Value,
    start: Instant,
) -> Result<[f64; 4]> {
    let streaming = body["stream"] == true;
    let body_bytes = serde_json::to_vec(body)?;
    measure_body_bytes(client, endpoint, body_bytes, streaming, start).await
}

async fn loopback_fixture(protocol: &'static str) -> (CodeyConfig, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let mock = tokio::spawn(async move {
        let mut requests = JoinSet::new();
        loop {
            tokio::select! {
                result = listener.accept() => {
                    let (mut socket, _) = result.unwrap();
                    socket.set_nodelay(true).unwrap();
                    requests.spawn(async move {
                        read_http_request(&mut socket).await.unwrap();
                        let (first, last) = fixture(protocol);
                        socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n").await.unwrap();
                        tokio::time::sleep(Duration::from_millis(10)).await;
                        write_chunked_frame(&mut socket, first.as_bytes(), "benchmark first chunk").await.unwrap();
                        tokio::time::sleep(Duration::from_millis(10)).await;
                        write_chunked_frame(&mut socket, last.as_bytes(), "benchmark last chunk").await.unwrap();
                        finish_chunked_response(&mut socket).await.unwrap();
                    });
                }
                result = requests.join_next(), if !requests.is_empty() => { result.unwrap().unwrap(); }
            }
        }
    });
    let mut route = ProviderProfile::new("Benchmark");
    route.id = "benchmark".into();
    route.api_key = "benchmark-placeholder".into();
    route.base_url = format!("http://{address}/v1");
    route.upstream_protocol = protocol.into();
    route.normalize();
    let provider = route.provider_id().to_string();
    let mut config = CodeyConfig {
        active_profile_id: route.id.clone(),
        profiles: vec![route],
        ..CodeyConfig::default()
    }
    .normalize();
    config
        .selected_models_by_provider
        .insert(provider, vec!["bench-model".into()]);
    (config, mock)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "opt-in local-router latency benchmark"]
async fn loopback_latency() {
    let only = std::env::var("CODEY_BENCH_PROTOCOL").ok();
    let concurrency = std::env::var("CODEY_BENCH_CONCURRENCY")
        .ok()
        .map(|v| v.parse::<usize>().unwrap());
    for (protocol, streaming) in [
        (UPSTREAM_PROTOCOL_OPENAI_RESPONSES, true),
        (UPSTREAM_PROTOCOL_OPENAI_CHAT_COMPLETIONS, true),
        (UPSTREAM_PROTOCOL_ANTHROPIC_MESSAGES, true),
        (UPSTREAM_PROTOCOL_OPENAI_CHAT_COMPLETIONS, false),
    ] {
        if only.as_deref().is_some_and(|value| value != protocol) {
            continue;
        }
        for workers in [1, 8, 32, 64] {
            if concurrency.is_some_and(|value| value != workers) {
                continue;
            }
            let (config, mock) = loopback_fixture(protocol).await;
            let router = LocalRouter::start(&config).await.unwrap();
            let client = reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(10))
                .build()
                .unwrap();
            for _ in 0..4 {
                measure_request(&client, &router.endpoint(), streaming)
                    .await
                    .unwrap();
            }
            let before = resources();
            let start = Instant::now();
            let mut jobs = JoinSet::new();
            for _ in 0..workers {
                let client = client.clone();
                let endpoint = router.endpoint();
                jobs.spawn(async move {
                    let mut samples = Vec::new();
                    for _ in 0..8 {
                        samples.push(measure_request(&client, &endpoint, streaming).await);
                    }
                    samples
                });
            }
            let mut first = Vec::new();
            let mut totals = Vec::new();
            let mut errors = 0;
            while let Some(result) = jobs.join_next().await {
                for sample in result.unwrap() {
                    match sample {
                        Ok((ttft, total)) => {
                            first.push(ttft);
                            totals.push(total);
                        }
                        Err(error) => {
                            errors += 1;
                            eprintln!("benchmark request failed: {error:#}");
                        }
                    }
                }
            }
            let elapsed = start.elapsed().as_secs_f64();
            let after = resources();
            assert!(!first.is_empty());
            println!(
                "BENCH {}",
                json!({"protocol":protocol,"stream":streaming,"concurrency":workers,
                "requests":workers*8,"errors":errors,"first_content_p50_ms":percentile(&mut first,50),
                "first_content_p95_ms":percentile(&mut first,95),"total_p50_ms":percentile(&mut totals,50),
                "total_p95_ms":percentile(&mut totals,95),"requests_per_second":first.len() as f64/elapsed,
                "cpu_ms":after.0-before.0,"process_peak_rss_mib":after.1})
            );
            router.stop().await.unwrap();
            mock.abort();
            let _ = mock.await;
            assert_eq!(errors, 0);
        }
    }
}

#[test]
#[ignore = "opt-in fragmented SSE parser benchmark"]
fn fragmented_sse_latency() {
    for size in [16 * 1024, 128 * 1024, 512 * 1024] {
        let bytes = sse(json!({"delta":"x".repeat(size)})).into_bytes();
        let mut samples = Vec::new();
        for _ in 0..8 {
            let mut buffer = Vec::new();
            let mut cursor = SseCursor::default();
            let start = Instant::now();
            let mut frames = 0;
            for chunk in bytes.chunks(256) {
                compact_sse_buffer(&mut buffer, &mut cursor);
                buffer.extend_from_slice(chunk);
                while let Some(frame) = take_next_sse_frame(&buffer, &mut cursor) {
                    std::hint::black_box(frame);
                    frames += 1;
                }
            }
            assert_eq!(frames, 1);
            samples.push(start.elapsed().as_secs_f64() * 1000.0);
        }
        println!(
            "BENCH {}",
            json!({"case":"fragmented_sse","event_bytes":size,"chunk_bytes":256,
            "p50_ms":percentile(&mut samples,50),"p95_ms":percentile(&mut samples,95)})
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "opt-in 200k-token streaming and portable history benchmark"]
async fn long_context_latency() -> Result<()> {
    fixture_directory()?;
    let body = json!({"model":"bench-model","stream":true,"input":[
        {"role":"user","content":"Inspect this synthetic log."},
        {"type":"function_call","call_id":"bench-call","name":"read_log","arguments":"{}"},
        {"type":"function_call_output","call_id":"bench-call","output":" log".repeat(200_000)},
        {"role":"user","content":"Continue."}]});
    let body_bytes = serde_json::to_vec(&body)?;
    let bytes = body_bytes.len();
    let client = test_http_client_builder()
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .build()?;
    for case in [
        UPSTREAM_PROTOCOL_OPENAI_RESPONSES,
        UPSTREAM_PROTOCOL_OPENAI_CHAT_COMPLETIONS,
        UPSTREAM_PROTOCOL_ANTHROPIC_MESSAGES,
        "client_materialize_plus_passthrough",
    ] {
        let restore = case == "client_materialize_plus_passthrough";
        let protocol = if restore {
            UPSTREAM_PROTOCOL_OPENAI_RESPONSES
        } else {
            case
        };
        let (config, mock) = loopback_fixture(protocol).await;
        let router = LocalRouter::start(&config).await?;
        let endpoint = router.endpoint();
        let route = RouterSnapshot::from_config(&config)
            .target_for_request("bench-model", None, None)?
            .route;
        let mut cache = PortableHistoryCache::default();
        let window = json!({"type":"compaction","encrypted_content":"fixture-only-window"});
        let compacted = json!({"model":"bench-model","stream":true,"input":[window]});
        if restore {
            let checkpoint = cache
                .capture("bench", &route, "bench-model", &body)
                .context("history capture")?;
            cache.remember(checkpoint, &json!({"status":"completed","output":[window]}));
        }
        let snapshot = cache.snapshot();
        let mut times: [Vec<f64>; 4] = Default::default();
        let before = resources();
        for _ in 0..20 {
            let request_bytes = if restore {
                let materialize_start = Instant::now();
                let restored = snapshot
                    .restoration("bench", &route, "bench-model", &compacted)
                    .and_then(|plan| plan.materialize())
                    .context("history restoration")?;
                times[3].push(materialize_start.elapsed().as_secs_f64() * 1000.0);
                anyhow::ensure!(restored["input"][2]["output"] == body["input"][2]["output"]);
                serde_json::to_vec(&restored)?
            } else {
                body_bytes.clone()
            };
            let start = Instant::now();
            let sample = measure_body_bytes(&client, &endpoint, request_bytes, true, start).await?;
            for i in 0..3 {
                times[i].push(sample[i]);
            }
        }
        let after = resources();
        let mut report = json!({"case":case,"samples":20,"payloadBytes":bytes,"estimatedTokens":bytes.div_ceil(4),
            "counter":"ceil(utf8_json_bytes/4)@1","processScope":"gateway+client+mock",
            "cpuMs":after.0-before.0,"peakRssMiB":after.1});
        for (name, mut values) in ["ttfbMs", "firstContentMs", "terminalMs", "materializeMs"]
            .into_iter()
            .zip(times)
        {
            if !values.is_empty() {
                report[name] =
                    json!({"p50":percentile(&mut values,50),"p95":percentile(&mut values,95)});
            }
        }
        println!("BENCH {report}");
        router.stop().await?;
        mock.abort();
        let _ = mock.await;
    }
    Ok(())
}
