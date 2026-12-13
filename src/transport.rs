use std::{convert::Infallible, sync::Arc, time::Duration};

use http_body_util::{BodyExt, Full};
use hyper::{
    body::{Bytes, Incoming},
    header::{CONTENT_LENGTH, TRANSFER_ENCODING},
    service::service_fn,
    Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::{net::TcpListener, sync::Semaphore, time::timeout};

use crate::service::Backend;

const MAX_CONNECTIONS: usize = 64;
const MAX_API_JOBS: usize = 4;
const MAX_BODY: usize = crate::MAX_POST_BODY_BYTES;
const READ_TIMEOUT: Duration = Duration::from_secs(10);

fn error(status: StatusCode) -> Response<Full<Bytes>> {
    let msg = match status {
        StatusCode::BAD_REQUEST => "잘못된 요청입니다.",
        StatusCode::REQUEST_TIMEOUT => "요청 시간이 초과되었습니다.",
        StatusCode::PAYLOAD_TOO_LARGE => "요청 본문이 너무 큽니다.",
        StatusCode::SERVICE_UNAVAILABLE => {
            "현재 처리 중인 요청이 많습니다. 잠시 후 다시 시도해 주세요."
        }
        _ => "서버 내부 오류가 발생했습니다.",
    };
    let mut resp =
        crate::build_json_response(status.as_u16(), &serde_json::json!({ "error": msg }));
    crate::add_header(&mut resp, "Connection", "close");
    let (parts, body) = resp.into_parts();
    Response::from_parts(parts, Full::new(Bytes::from(body)))
}

async fn dispatch(
    request: Request<Incoming>,
    backend: Arc<Backend>,
    port: u16,
    api_jobs: Arc<Semaphore>,
    require_same_origin: bool,
) -> Result<Response<Full<Bytes>>, Infallible> {
    // Hyper rejects invalid framing. This service accepts only a single Content-Length
    // and deliberately does not accept streaming transfer encodings.
    if request.headers().contains_key(TRANSFER_ENCODING) {
        return Ok(error(StatusCode::BAD_REQUEST));
    }
    let mut content_lengths = request.headers().get_all(CONTENT_LENGTH).iter();
    if let Some(first_len) = content_lengths.next() {
        if content_lengths.next().is_some() {
            return Ok(error(StatusCode::BAD_REQUEST));
        }
        let Ok(declared) = first_len
            .to_str()
            .ok()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .ok_or(())
        else {
            return Ok(error(StatusCode::BAD_REQUEST));
        };
        if declared > MAX_BODY {
            return Ok(error(StatusCode::PAYLOAD_TOO_LARGE));
        }
    }
    let (parts, mut body) = request.into_parts();
    let body_result = timeout(READ_TIMEOUT, async {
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
    let bytes = match body_result {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(status)) => return Ok(error(status)),
        Err(_) => return Ok(error(StatusCode::REQUEST_TIMEOUT)),
    };
    let permit = if parts.uri.path().starts_with("/api/") {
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

pub(crate) async fn serve(
    listener: TcpListener,
    backend: Arc<Backend>,
    require_same_origin: bool,
) -> std::io::Result<()> {
    serve_with_limit(
        listener,
        backend,
        Arc::new(Semaphore::new(MAX_API_JOBS)),
        require_same_origin,
    )
    .await
}

async fn serve_with_limit(
    listener: TcpListener,
    backend: Arc<Backend>,
    api_jobs: Arc<Semaphore>,
    require_same_origin: bool,
) -> std::io::Result<()> {
    let port = listener.local_addr()?.port();
    let connections = Arc::new(Semaphore::new(MAX_CONNECTIONS));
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
            let service = service_fn(move |request| {
                dispatch(
                    request,
                    backend.clone(),
                    port,
                    api_jobs.clone(),
                    require_same_origin,
                )
            });
            let mut builder = hyper::server::conn::http1::Builder::new();
            builder
                .timer(TokioTimer::new())
                .header_read_timeout(READ_TIMEOUT)
                .max_buf_size(16 * 1024)
                .keep_alive(false);
            let _ = builder
                .serve_connection(TokioIo::new(stream), service)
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
                    "POST /api/search HTTP/1.1\r\nHost: localhost:{port}\r\nContent-Length: 12\r\n\r\n{{"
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
}
