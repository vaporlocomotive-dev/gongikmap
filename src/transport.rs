use std::{
    convert::Infallible,
    future::Future,
    io::IoSlice,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};

use http_body_util::{BodyExt, Full};
use hyper::{
    body::{Bytes, Incoming},
    header::{CONTENT_LENGTH, TRANSFER_ENCODING},
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::TcpListener,
    sync::Semaphore,
    time::{timeout, Sleep},
};

use crate::service::Backend;

const MAX_CONNECTIONS: usize = 64;
const MAX_API_JOBS: usize = 4;
const MAX_BODY: usize = crate::MAX_POST_BODY_BYTES;
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);

struct WriteTimeoutStream<S> {
    inner: S,
    write_timeout: Duration,
    write_sleep: Option<Pin<Box<Sleep>>>,
}

impl<S> WriteTimeoutStream<S> {
    fn new(inner: S, write_timeout: Duration) -> Self {
        Self {
            inner,
            write_timeout,
            write_sleep: None,
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for WriteTimeoutStream<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> WriteTimeoutStream<S> {
    fn poll_write_with_timeout<T>(
        &mut self,
        cx: &mut Context<'_>,
        arm_on_ready: bool,
        op: impl FnOnce(Pin<&mut S>, &mut Context<'_>) -> Poll<std::io::Result<T>>,
    ) -> Poll<std::io::Result<T>> {
        // Keep-alive is disabled, so each connection writes at most one buffered response.
        // Arm a single total write deadline on the first non-empty write (or first Pending
        // flush/shutdown) and never reset it on partial progress so a slow-read trickle
        // client cannot hold a connection permit indefinitely.
        if let Some(sleep) = self.write_sleep.as_ref() {
            if tokio::time::Instant::now() >= sleep.deadline() {
                return Poll::Ready(Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "response write timed out",
                )));
            }
        }
        match op(Pin::new(&mut self.inner), cx) {
            Poll::Ready(result) => {
                if arm_on_ready && self.write_sleep.is_none() {
                    self.write_sleep = Some(Box::pin(tokio::time::sleep(self.write_timeout)));
                }
                Poll::Ready(result)
            }
            Poll::Pending => {
                let sleep = self
                    .write_sleep
                    .get_or_insert_with(|| Box::pin(tokio::time::sleep(self.write_timeout)));
                if sleep.as_mut().poll(cx).is_ready() {
                    Poll::Ready(Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "response write timed out",
                    )))
                } else {
                    Poll::Pending
                }
            }
        }
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for WriteTimeoutStream<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        self.poll_write_with_timeout(cx, !buf.is_empty(), |inner, cx| inner.poll_write(cx, buf))
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        self.poll_write_with_timeout(cx, false, |inner, cx| inner.poll_flush(cx))
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        self.poll_write_with_timeout(cx, false, |inner, cx| inner.poll_shutdown(cx))
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[IoSlice<'_>],
    ) -> Poll<std::io::Result<usize>> {
        let non_empty = bufs.iter().any(|b| !b.is_empty());
        self.poll_write_with_timeout(cx, non_empty, |inner, cx| {
            inner.poll_write_vectored(cx, bufs)
        })
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }
}

fn error_with_message(status: StatusCode, msg: &str) -> Response<Full<Bytes>> {
    let mut resp =
        crate::build_json_response(status.as_u16(), &serde_json::json!({ "error": msg }));
    crate::add_header(&mut resp, "Connection", "close");
    let (parts, body) = resp.into_parts();
    Response::from_parts(parts, Full::new(Bytes::from(body)))
}

fn error(status: StatusCode) -> Response<Full<Bytes>> {
    let msg = match status {
        StatusCode::BAD_REQUEST => "잘못된 요청입니다.",
        StatusCode::FORBIDDEN => "Forbidden",
        StatusCode::METHOD_NOT_ALLOWED => "Method not allowed",
        StatusCode::REQUEST_TIMEOUT => "요청 시간이 초과되었습니다.",
        StatusCode::PAYLOAD_TOO_LARGE => "요청 본문이 너무 큽니다.",
        StatusCode::URI_TOO_LONG => "URI too long",
        StatusCode::SERVICE_UNAVAILABLE => {
            "현재 처리 중인 요청이 많습니다. 잠시 후 다시 시도해 주세요."
        }
        _ => "서버 내부 오류가 발생했습니다.",
    };
    error_with_message(status, msg)
}

async fn dispatch(
    request: Request<Incoming>,
    backend: Arc<Backend>,
    port: u16,
    api_jobs: Arc<Semaphore>,
    require_same_origin: bool,
    read_timeout: Duration,
) -> Result<Response<Full<Bytes>>, Infallible> {
    // Hyper rejects invalid framing. This service accepts only a single Content-Length
    // and deliberately does not accept streaming transfer encodings.
    if request.headers().contains_key(TRANSFER_ENCODING) {
        return Ok(error(StatusCode::BAD_REQUEST));
    }
    let mut declared_content_length = 0usize;
    let mut content_lengths = request.headers().get_all(CONTENT_LENGTH).iter();
    if let Some(first_len) = content_lengths.next() {
        if content_lengths.next().is_some() {
            return Ok(error(StatusCode::BAD_REQUEST));
        }
        let Ok(declared) = first_len
            .to_str()
            .ok()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|s| s.parse::<usize>().ok())
            .ok_or(())
        else {
            return Ok(error(StatusCode::BAD_REQUEST));
        };
        if declared > MAX_BODY {
            return Ok(error(StatusCode::PAYLOAD_TOO_LARGE));
        }
        declared_content_length = declared;
    }
    // Enforce DNS-rebinding Host, URI-authority, URI-length, /api/* origin, method,
    // GET-body, sensitive-query, and POST Content-Type/empty-body guards before reading
    // bodies or consuming API slots.
    if crate::has_disallowed_uri_authority(request.uri()) {
        return Ok(error(StatusCode::FORBIDDEN));
    }
    let headers = crate::request_headers(request.headers());
    let Some(validated_host) = crate::validate_host(&headers, port) else {
        return Ok(error(StatusCode::FORBIDDEN));
    };
    let raw_url = request
        .uri()
        .path_and_query()
        .map_or("", |value| value.as_str());
    if !raw_url.starts_with('/') {
        return Ok(error(StatusCode::FORBIDDEN));
    }
    if crate::is_request_target_too_long(raw_url) {
        return Ok(error(StatusCode::URI_TOO_LONG));
    }
    let (path, query_str) = raw_url
        .split_once('?')
        .map_or((raw_url, ""), |(path_only, query)| (path_only, query));
    if crate::is_api_path(path)
        && !crate::validate_api_origin_policy(&headers, &validated_host, require_same_origin)
    {
        return Ok(error(StatusCode::FORBIDDEN));
    }
    if crate::has_sensitive_query_key(query_str) {
        return Ok(error_with_message(
            StatusCode::BAD_REQUEST,
            crate::SENSITIVE_QUERY_ERROR,
        ));
    }
    if !crate::is_method_allowed(request.method(), path) {
        let mut resp = error(StatusCode::METHOD_NOT_ALLOWED);
        resp.headers_mut().insert(
            hyper::header::ALLOW,
            hyper::header::HeaderValue::from_static(crate::allowed_methods_header(path)),
        );
        return Ok(resp);
    }
    if *request.method() == Method::GET && declared_content_length > 0 {
        return Ok(error(StatusCode::BAD_REQUEST));
    }
    if *request.method() == Method::POST {
        if let Err((status, msg)) = crate::validate_json_content_type(&headers) {
            let code = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_REQUEST);
            return Ok(error_with_message(code, msg));
        }
        if declared_content_length == 0 {
            return Ok(error_with_message(
                StatusCode::BAD_REQUEST,
                "JSON 객체가 필요합니다.",
            ));
        }
    }
    let (parts, mut body) = request.into_parts();
    let bytes = if parts.method == Method::GET {
        Vec::new()
    } else {
        let body_result = timeout(read_timeout, async {
            let mut bytes = Vec::new();
            while let Some(frame) = body.frame().await {
                let frame = frame.map_err(|_| StatusCode::BAD_REQUEST)?;
                if let Ok(data) = frame.into_data() {
                    if data.len() > MAX_BODY.saturating_sub(bytes.len()) {
                        return Err(StatusCode::PAYLOAD_TOO_LARGE);
                    }
                    bytes.extend_from_slice(&data);
                } else {
                    return Err(StatusCode::BAD_REQUEST);
                }
            }
            Ok(bytes)
        })
        .await;
        match body_result {
            Ok(Ok(bytes)) => bytes,
            Ok(Err(status)) => return Ok(error(status)),
            Err(_) => return Ok(error(StatusCode::REQUEST_TIMEOUT)),
        }
    };
    let permit = if crate::is_api_path(parts.uri.path()) {
        match api_jobs.try_acquire_owned() {
            Ok(permit) => Some(permit),
            Err(_) => return Ok(error(StatusCode::SERVICE_UNAVAILABLE)),
        }
    } else {
        None
    };
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        crate::handle_request_with_policy(
            Request::from_parts(parts, bytes),
            &backend,
            port,
            require_same_origin,
        )
    })
    .await;
    match result {
        Ok(response) => {
            let (parts, body) = response.into_parts();
            Ok(Response::from_parts(parts, Full::new(Bytes::from(body))))
        }
        Err(_) => Ok(error(StatusCode::INTERNAL_SERVER_ERROR)),
    }
}

async fn serve_io<S>(
    stream: S,
    backend: Arc<Backend>,
    port: u16,
    api_jobs: Arc<Semaphore>,
    require_same_origin: bool,
    read_timeout: Duration,
    write_timeout: Duration,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let service = service_fn(move |request| {
        dispatch(
            request,
            backend.clone(),
            port,
            api_jobs.clone(),
            require_same_origin,
            read_timeout,
        )
    });
    let mut builder = hyper::server::conn::http1::Builder::new();
    builder
        .timer(TokioTimer::new())
        .header_read_timeout(read_timeout)
        .max_buf_size(16 * 1024)
        .keep_alive(false);
    let io = TokioIo::new(WriteTimeoutStream::new(stream, write_timeout));
    let _ = builder.serve_connection(io, service).await;
}

pub(crate) async fn serve(
    listener: TcpListener,
    backend: Arc<Backend>,
    require_same_origin: bool,
) -> std::io::Result<()> {
    serve_with_limits(
        listener,
        backend,
        Arc::new(Semaphore::new(MAX_CONNECTIONS)),
        Arc::new(Semaphore::new(MAX_API_JOBS)),
        require_same_origin,
        READ_TIMEOUT,
        WRITE_TIMEOUT,
    )
    .await
}

#[cfg(test)]
async fn serve_with_limit(
    listener: TcpListener,
    backend: Arc<Backend>,
    api_jobs: Arc<Semaphore>,
    require_same_origin: bool,
) -> std::io::Result<()> {
    serve_with_limits(
        listener,
        backend,
        Arc::new(Semaphore::new(MAX_CONNECTIONS)),
        api_jobs,
        require_same_origin,
        READ_TIMEOUT,
        WRITE_TIMEOUT,
    )
    .await
}

async fn serve_with_limits(
    listener: TcpListener,
    backend: Arc<Backend>,
    connections: Arc<Semaphore>,
    api_jobs: Arc<Semaphore>,
    require_same_origin: bool,
    read_timeout: Duration,
    write_timeout: Duration,
) -> std::io::Result<()> {
    let port = listener.local_addr()?.port();
    loop {
        let (stream, _) = match listener.accept().await {
            Ok(connection) => connection,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => {
                eprintln!("connection accept failed: {error}");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let Ok(permit) = connections.clone().try_acquire_owned() else {
            continue;
        };
        let backend = backend.clone();
        let api_jobs = api_jobs.clone();
        tokio::spawn(async move {
            let _permit = permit;
            serve_io(
                stream,
                backend,
                port,
                api_jobs,
                require_same_origin,
                read_timeout,
                write_timeout,
            )
            .await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn serves_static_and_times_out_incomplete_request() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let backend = Arc::new(Backend::new(crate::service::KakaoKey::from_option(None)));
        let api_jobs = Arc::new(Semaphore::new(MAX_API_JOBS));
        let held_jobs = api_jobs
            .clone()
            .acquire_many_owned(MAX_API_JOBS as u32)
            .await
            .unwrap();
        let server = tokio::spawn(serve_with_limit(listener, backend, api_jobs, false));

        let mut partial = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        partial
            .write_all(
                format!(
                    "POST /api/search HTTP/1.1\r\nHost: localhost:{port}\r\nContent-Type: application/json\r\nContent-Length: 12\r\n\r\n{{"
                )
                .as_bytes(),
            )
            .await
            .unwrap();

        // Declared Content-Length exceeding MAX_BODY is rejected immediately with 413.
        let mut oversized = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        oversized
            .write_all(
                format!(
                    "POST /api/search HTTP/1.1\r\nHost: localhost:{port}\r\nContent-Type: application/json\r\nContent-Length: 40000\r\nConnection: close\r\n\r\n{{}}"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut oversized_resp = Vec::new();
        timeout(
            Duration::from_secs(3),
            oversized.read_to_end(&mut oversized_resp),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(oversized_resp.starts_with(b"HTTP/1.1 413"));
        let oversized_text = String::from_utf8_lossy(&oversized_resp);
        assert!(oversized_text.contains("content-security-policy:"));
        assert!(oversized_text.contains("x-frame-options: DENY"));

        let mut static_request = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        static_request
            .write_all(
                format!("GET / HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
        let mut response = Vec::new();
        timeout(
            Duration::from_secs(3),
            static_request.read_to_end(&mut response),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(response.starts_with(b"HTTP/1.1 200"));
        let mut api_request = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        api_request
            .write_all(
                format!(
                    "GET /api/sigungus HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut response = Vec::new();
        timeout(
            Duration::from_secs(3),
            api_request.read_to_end(&mut response),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(response.starts_with(b"HTTP/1.1 503"));
        let text = String::from_utf8_lossy(&response);
        assert!(text.contains("content-type: application/json; charset=utf-8"));
        assert!(text.contains("cache-control: no-store"));
        assert!(text.contains("x-content-type-options: nosniff"));
        assert!(text.contains("x-frame-options: DENY"));
        assert!(text.contains("content-security-policy:"));
        assert!(text.contains("referrer-policy: no-referrer"));
        assert!(text.contains("cross-origin-resource-policy: same-origin"));
        let (_, json_body) = text.split_once("\r\n\r\n").unwrap();
        let parsed: serde_json::Value = serde_json::from_str(json_body).unwrap();
        assert!(parsed["error"].as_str().is_some_and(|s| !s.is_empty()));
        drop(held_jobs);
        let mut response = Vec::new();
        timeout(
            Duration::from_secs(READ_TIMEOUT.as_secs() + 3),
            partial.read_to_end(&mut response),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(response.starts_with(b"HTTP/1.1 408"));
        server.abort();
    }

    #[tokio::test]
    async fn transport_rejects_dns_rebinding_host_and_cross_origin_before_body_or_api_slot() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let backend = Arc::new(Backend::new(crate::service::KakaoKey::from_option(None)));
        let api_jobs = Arc::new(Semaphore::new(MAX_API_JOBS));
        // Exhaust all API slots to prove Host/Origin/Sec-Fetch-Site guards reject immediately with 403.
        let _held = api_jobs
            .clone()
            .acquire_many_owned(MAX_API_JOBS as u32)
            .await
            .unwrap();
        let server = tokio::spawn(serve_with_limit(listener, backend, api_jobs, false));

        let send_raw = |raw: String| async move {
            let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .unwrap();
            stream.write_all(raw.as_bytes()).await.unwrap();
            let mut response = Vec::new();
            timeout(Duration::from_secs(3), stream.read_to_end(&mut response))
                .await
                .unwrap()
                .unwrap();
            String::from_utf8_lossy(&response).into_owned()
        };

        // Even with an incomplete POST body and saturated api_jobs, forged Host / cross-origin fails fast with 403 + no-store.
        for raw in [
            format!("GET / HTTP/1.1\r\nHost: evil.example:{port}\r\nConnection: close\r\n\r\n"),
            format!(
                "POST /api/search HTTP/1.1\r\nHost: rebind.attacker:{port}\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{{"
            ),
            format!(
                "POST /api/search HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://evil.example\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{{"
            ),
            format!(
                "POST /api/search HTTP/1.1\r\nHost: localhost:{port}\r\nSec-Fetch-Site: cross-site\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{{"
            ),
            format!(
                "GET /api/sigungus HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nSec-Fetch-Site: same-origin\r\nSec-Fetch-Site: none\r\nConnection: close\r\n\r\n"
            ),
            format!(
                "GET http://evil.example/api/sigungus HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            ),
        ] {
            let text = send_raw(raw.clone()).await;
            assert!(
                text.starts_with("HTTP/1.1 403"),
                "expected 403 for {raw:?}, got: {text:?}"
            );
            assert!(
                text.contains("cache-control: no-store"),
                "missing no-store for {raw:?}: {text:?}"
            );
            assert!(text.contains("x-frame-options: DENY"));
            assert!(text.contains("x-content-type-options: nosniff"));
        }

        // Duplicate Host headers must be rejected (400 by HTTP/1 parser or 403 by Host guard).
        let dup_host = send_raw(format!(
            "GET /api/sigungus HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nHost: evil.example:{port}\r\nConnection: close\r\n\r\n"
        ))
        .await;
        assert!(
            dup_host.starts_with("HTTP/1.1 400") || dup_host.starts_with("HTTP/1.1 403"),
            "unexpected duplicate Host response: {dup_host:?}"
        );

        // Disallowed methods, GET with body, and PII query keys fail fast before body read or API slot acquisition.
        for (raw, expected_prefix) in [
            (
                format!(
                    "POST / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{{"
                ),
                "HTTP/1.1 405",
            ),
            (
                format!(
                    "DELETE /api/sigungus HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 50\r\n\r\n{{"
                ),
                "HTTP/1.1 405",
            ),
            (
                format!(
                    "GET /api/search HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 50\r\n\r\n{{"
                ),
                "HTTP/1.1 405",
            ),
            (
                format!(
                    "GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 50\r\n\r\n{{"
                ),
                "HTTP/1.1 400",
            ),
            (
                format!(
                    "GET /api/competition?sigungu=11680&address=secret HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
                ),
                "HTTP/1.1 400",
            ),
            (
                format!(
                    "POST /api/search?address=secret HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{{"
                ),
                "HTTP/1.1 400",
            ),
            (
                format!(
                    "GET /api/search?address=secret HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
                ),
                "HTTP/1.1 400",
            ),
            (
                format!(
                    "POST /api/search HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 50\r\n\r\n{{"
                ),
                "HTTP/1.1 415",
            ),
            (
                format!(
                    "POST /api/search HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: text/plain\r\nContent-Length: 50\r\n\r\n{{"
                ),
                "HTTP/1.1 415",
            ),
            (
                format!(
                    "POST /api/search HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{{"
                ),
                "HTTP/1.1 400",
            ),
            (
                format!(
                    "POST /api/search HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                ),
                "HTTP/1.1 400",
            ),
            (
                format!(
                    "POST /api/search HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n"
                ),
                "HTTP/1.1 400",
            ),
        ] {
            let text = send_raw(raw.clone()).await;
            assert!(
                text.starts_with(expected_prefix),
                "expected {expected_prefix} for {raw:?}, got: {text:?}"
            );
            assert!(text.contains("cache-control: no-store"));
            assert!(text.contains("x-frame-options: DENY"));
            assert!(text.contains("x-content-type-options: nosniff"));
        }

        server.abort();
    }

    #[tokio::test]
    async fn transport_times_out_stalled_response_writes_and_idle_connections() {
        let backend = Arc::new(Backend::new(crate::service::KakaoKey::from_option(None)));
        let api_jobs = Arc::new(Semaphore::new(MAX_API_JOBS));

        // 1) Stalled response write (slow-read client) must time out promptly and exit.
        let (mut client, server_io) = tokio::io::duplex(64);
        let server_task = tokio::spawn(serve_io(
            server_io,
            backend.clone(),
            8770,
            api_jobs.clone(),
            false,
            Duration::from_secs(2),
            Duration::from_millis(120),
        ));
        client
            .write_all(b"GET /competition.js HTTP/1.1\r\nHost: 127.0.0.1:8770\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        // Deliberately never read from `client` so the 64-byte duplex buffer stalls response writes.
        timeout(Duration::from_secs(2), server_task)
            .await
            .expect("stalled response write should time out")
            .unwrap();
        drop(client);

        // 1b) Trickle slow-read client (reads 1 byte faster than write_timeout) must NOT
        //     reset the total response write deadline.
        // Capacity 1 keeps the post-timeout client backlog tiny so draining it after the
        // server stops cannot race the outer timeout on coarse Windows timer ticks.
        let (mut trickle_client, trickle_server_io) = tokio::io::duplex(1);
        let trickle_server = tokio::spawn(serve_io(
            trickle_server_io,
            backend.clone(),
            8770,
            api_jobs.clone(),
            false,
            Duration::from_secs(2),
            Duration::from_millis(120),
        ));
        trickle_client
            .write_all(
                b"GET /competition.js HTTP/1.1\r\nHost: 127.0.0.1:8770\r\nConnection: close\r\n\r\n",
            )
            .await
            .unwrap();
        let reader = tokio::spawn(async move {
            let mut byte = [0u8; 1];
            let mut total = 0usize;
            while let Ok(1) = trickle_client.read(&mut byte).await {
                total += 1;
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            total
        });
        timeout(Duration::from_secs(2), trickle_server)
            .await
            .expect("trickle slow-read response write should hit total write deadline")
            .unwrap();
        let bytes_read = timeout(Duration::from_secs(2), reader)
            .await
            .unwrap()
            .unwrap();
        assert!(
            bytes_read < include_bytes!("../web/competition.js").len(),
            "trickle client should be cut off before full response transfer"
        );

        // 2) A 0-byte idle TCP connection must time out and release its connection permit.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let connections = Arc::new(Semaphore::new(1));
        let server = tokio::spawn(serve_with_limits(
            listener,
            backend,
            connections.clone(),
            api_jobs,
            false,
            Duration::from_millis(150),
            Duration::from_millis(150),
        ));

        let _idle = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        // Wait for the 0-byte idle connection to time out and release the single permit.
        tokio::time::sleep(Duration::from_millis(350)).await;
        assert_eq!(
            connections.available_permits(),
            1,
            "idle connection should release its permit after read timeout"
        );

        let mut ok_req = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        ok_req
            .write_all(
                format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
        let mut resp = Vec::new();
        timeout(Duration::from_secs(2), ok_req.read_to_end(&mut resp))
            .await
            .unwrap()
            .unwrap();
        assert!(resp.starts_with(b"HTTP/1.1 200"));
        server.abort();
    }
}
