mod commute_zone;
mod competition;
mod portfolio;
mod route_detail;
mod service;
mod transport;

use std::collections::HashMap;
use std::io::Read;
use std::net::{Ipv4Addr, SocketAddr};
use std::panic;
use std::sync::Arc;

use hyper::header::{HeaderName, HeaderValue};
use hyper::{HeaderMap, Method, Request, Response, StatusCode};
use serde_json::json;

use service::{percent_decode, Backend, KakaoKey, ProfileFilter, SearchError};

const DEFAULT_PORT: u16 = 8770;
const MAX_REQUEST_TARGET_BYTES: usize = 4096;
pub(crate) const MAX_POST_BODY_BYTES: usize = 32_768;
const MAX_JSON_KEYS: usize = 32;
const MAX_JSON_ARRAY_ITEMS: usize = 80;
const MAX_PARAM_VALUE_BYTES: usize = 2048;
const MAX_SERVICE_FIELD_CODES_RAW_BYTES: usize = 1800;
const SENSITIVE_QUERY_KEYS: [&str; 4] = ["address", "instAddress", "filters", "myStack"];
pub(crate) const SENSITIVE_QUERY_ERROR: &str = "민감한 입력은 POST 본문으로 전송해야 합니다.";
const HTML_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const NON_HTML_CSP: &str = "default-src 'none'; frame-ancestors 'none'";

fn parse_port(raw: Option<&str>) -> Result<u16, String> {
    match raw {
        None => Ok(DEFAULT_PORT),
        Some(val) => val
            .trim()
            .parse::<u16>()
            .map_err(|_| "invalid PORT".to_owned()),
    }
}

fn load_port() -> Result<u16, String> {
    match std::env::var("PORT") {
        Ok(val) => parse_port(Some(&val)),
        Err(std::env::VarError::NotPresent) => parse_port(None),
        Err(std::env::VarError::NotUnicode(_)) => Err("PORT must be valid UTF-8".to_string()),
    }
}

fn parse_bool_env(name: &str, raw: Option<&str>) -> Result<bool, String> {
    match raw.map(str::trim) {
        None | Some("") => Ok(false),
        Some(v) if v == "0" || v.eq_ignore_ascii_case("false") => Ok(false),
        Some(v) if v == "1" || v.eq_ignore_ascii_case("true") => Ok(true),
        Some(_) => Err(format!("invalid {name}")),
    }
}

fn load_bool_env(name: &str) -> Result<bool, String> {
    match std::env::var(name) {
        Ok(val) => parse_bool_env(name, Some(&val)),
        Err(std::env::VarError::NotPresent) => parse_bool_env(name, None),
        Err(std::env::VarError::NotUnicode(_)) => Err(format!("{name} must be valid UTF-8")),
    }
}

fn loopback_bind_addr(port: u16) -> SocketAddr {
    SocketAddr::from((Ipv4Addr::LOCALHOST, port))
}

#[tokio::main]
async fn main() {
    panic::set_hook(Box::new(|_| eprintln!("application panic")));

    let port = load_port().unwrap_or_else(|e| {
        eprintln!("{e}");
        std::process::exit(1);
    });
    let require_same_origin = load_bool_env("REQUIRE_SAME_ORIGIN").unwrap_or_else(|e| {
        eprintln!("{e}");
        std::process::exit(1);
    });
    let bind_addr = loopback_bind_addr(port);

    let (kakao_key, key_warnings) = KakaoKey::load_with_warnings();
    for warning in key_warnings {
        eprintln!("{warning}");
    }
    let backend = Arc::new(Backend::new(kakao_key));

    let server = tokio::net::TcpListener::bind(bind_addr)
        .await
        .unwrap_or_else(|e| {
            eprintln!("failed to bind {bind_addr}: {e}");
            std::process::exit(1);
        });
    let bound_port = server.local_addr().map(|addr| addr.port()).unwrap_or(port);
    let key_mode = if backend.has_kakao_key() {
        "kakao key: configured"
    } else {
        "kakao key: missing (fail-closed)"
    };
    let origin_mode = if require_same_origin {
        ", require same-origin: on"
    } else {
        ""
    };
    eprintln!("gongikmap listening on http://127.0.0.1:{bound_port} ({key_mode}{origin_mode})");

    if let Err(e) = transport::serve(server, backend, require_same_origin).await {
        eprintln!("server failed: {e}");
        std::process::exit(1);
    }
}

#[derive(Clone)]
pub(crate) struct Header {
    field: HeaderName,
    value: HeaderValue,
}

pub(crate) fn request_headers(headers: &HeaderMap) -> Vec<Header> {
    headers
        .iter()
        .map(|(field, value)| Header {
            field: field.clone(),
            value: value.clone(),
        })
        .collect()
}

pub(crate) fn is_api_path(path: &str) -> bool {
    path == "/api" || path.starts_with("/api/")
}

pub(crate) fn allowed_methods_header(path: &str) -> &'static str {
    if matches!(
        path,
        "/api/search" | "/api/commute-zone" | "/api/route-detail"
    ) {
        "POST"
    } else if matches!(
        path,
        "/api/competition" | "/api/institution-catalog" | "/api/portfolio" | "/api/compare"
    ) {
        "GET, POST"
    } else {
        "GET"
    }
}

pub(crate) fn is_method_allowed(method: &Method, path: &str) -> bool {
    let post_only = matches!(
        path,
        "/api/search" | "/api/commute-zone" | "/api/route-detail"
    );
    let post_allowed = post_only
        || matches!(
            path,
            "/api/competition" | "/api/institution-catalog" | "/api/portfolio" | "/api/compare"
        );
    (*method == Method::GET && !post_only) || (*method == Method::POST && post_allowed)
}

fn contains_sensitive_key(params: &HashMap<String, String>) -> bool {
    params.keys().any(|key| {
        SENSITIVE_QUERY_KEYS
            .iter()
            .any(|sensitive| key.eq_ignore_ascii_case(sensitive))
    })
}

pub(crate) fn has_sensitive_query_key(query_str: &str) -> bool {
    if query_str.is_empty() {
        return false;
    }
    contains_sensitive_key(&parse_query(query_str))
}

pub(crate) fn has_disallowed_uri_authority(uri: &hyper::Uri) -> bool {
    uri.scheme().is_some() || uri.authority().is_some()
}

pub(crate) fn validate_host(headers: &[Header], port: u16) -> Option<String> {
    let mut hosts = headers
        .iter()
        .filter(|h| h.field.as_str().eq_ignore_ascii_case("Host"))
        .map(|h| h.value.to_str().unwrap_or(""));
    let host = hosts.next()?;
    if hosts.next().is_some() {
        return None;
    }

    let ip_with_port = format!("127.0.0.1:{port}");
    if host == ip_with_port {
        return Some(ip_with_port);
    }
    let local_with_port = format!("localhost:{port}");
    if host.eq_ignore_ascii_case(&local_with_port) {
        return Some(local_with_port);
    }
    if port == 80 {
        if host == "127.0.0.1" {
            return Some("127.0.0.1".to_string());
        }
        if host.eq_ignore_ascii_case("localhost") {
            return Some("localhost".to_string());
        }
    }
    None
}

#[cfg(test)]
fn validate_api_origin(headers: &[Header], validated_host: &str) -> bool {
    validate_api_origin_policy(headers, validated_host, false)
}

pub(crate) fn validate_api_origin_policy(
    headers: &[Header],
    validated_host: &str,
    require_same_origin: bool,
) -> bool {
    let mut fetch_sites = headers
        .iter()
        .filter(|h| h.field.as_str().eq_ignore_ascii_case("Sec-Fetch-Site"))
        .map(|h| h.value.to_str().unwrap_or(""));
    let site = fetch_sites.next();
    if fetch_sites.next().is_some() || site.is_some_and(|v| !matches!(v, "same-origin" | "none")) {
        return false;
    }
    let has_same_site = site == Some("same-origin");

    let bare_port80 = validated_host.strip_suffix(":80");
    let matches_expected = |value: &str, suffix_ok: bool| {
        [Some(validated_host), bare_port80]
            .into_iter()
            .flatten()
            .map(|host| format!("http://{host}"))
            .any(|expected| {
                if suffix_ok {
                    value
                        .strip_prefix(&expected)
                        .is_some_and(|path| path.is_empty() || path.starts_with(['/', '?', '#']))
                } else {
                    value == expected
                }
            })
    };

    let mut origins = headers
        .iter()
        .filter(|h| h.field.as_str().eq_ignore_ascii_case("Origin"));
    let origin = origins.next();
    if origin.is_some_and(|h| !matches_expected(h.value.to_str().unwrap_or(""), false))
        || origins.next().is_some()
    {
        return false;
    }
    let mut referers = headers
        .iter()
        .filter(|h| h.field.as_str().eq_ignore_ascii_case("Referer"));
    let referer = referers.next();
    if referer.is_some_and(|h| !matches_expected(h.value.to_str().unwrap_or(""), true))
        || referers.next().is_some()
    {
        return false;
    }
    !require_same_origin || has_same_site || origin.is_some() || referer.is_some()
}

pub(crate) fn is_request_target_too_long(url: &str) -> bool {
    url.len() > MAX_REQUEST_TARGET_BYTES
}

fn public_upstream_error(raw: &str) -> &'static str {
    if raw.starts_with("기준 주소 조회 실패") {
        "기준 주소 조회 실패"
    } else if raw.starts_with("2027 티오 목록 조회 실패") {
        "2027 티오 목록 조회 실패"
    } else if raw.starts_with("기관 목록 조회 실패") {
        "기관 목록 조회 실패"
    } else if raw.starts_with("모집 자료 조회 실패") {
        "모집 자료 조회 실패"
    } else if raw.starts_with("모집 자료 형식 오류") {
        "모집 자료 형식 오류"
    } else {
        "외부 데이터 조회 실패"
    }
}

#[cfg(test)]
fn handle_request(request: Request<Vec<u8>>, backend: &Backend, port: u16) -> Response<Vec<u8>> {
    handle_request_with_policy(request, backend, port, false)
}

fn parse_positive_u32(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 10 || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    trimmed.parse::<u32>().ok().filter(|v| *v > 0)
}

fn parse_positive_u64(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 20 || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    trimmed.parse::<u64>().ok().filter(|v| *v > 0)
}

pub(crate) fn handle_request_with_policy(
    request: Request<Vec<u8>>,
    backend: &Backend,
    port: u16,
    require_same_origin: bool,
) -> Response<Vec<u8>> {
    if has_disallowed_uri_authority(request.uri()) {
        return build_json_response(403, &json!({ "error": "Forbidden" }));
    }
    let headers = request_headers(request.headers());
    let Some(validated_host) = validate_host(&headers, port) else {
        return build_json_response(403, &json!({ "error": "Forbidden" }));
    };

    let raw_url = request
        .uri()
        .path_and_query()
        .map_or("", |value| value.as_str());
    if !raw_url.starts_with('/') {
        return build_json_response(403, &json!({ "error": "Forbidden" }));
    }
    if is_request_target_too_long(raw_url) {
        return build_json_response(414, &json!({ "error": "URI too long" }));
    }

    let (path, query_str) = match raw_url.split_once('?') {
        Some((p, q)) => (p, q),
        None => (raw_url, ""),
    };

    if is_api_path(path)
        && !validate_api_origin_policy(&headers, &validated_host, require_same_origin)
    {
        return build_json_response(403, &json!({ "error": "Forbidden" }));
    }
    if has_sensitive_query_key(query_str) {
        return build_json_response(400, &json!({ "error": SENSITIVE_QUERY_ERROR }));
    }
    if !is_method_allowed(request.method(), path) {
        let mut resp = build_json_response(405, &json!({"error":"Method not allowed"}));
        add_header(&mut resp, "Allow", allowed_methods_header(path));
        return resp;
    }
    if *request.method() == Method::GET && !request.body().is_empty() {
        return build_json_response(400, &json!({ "error": "잘못된 요청입니다." }));
    }
    let params = match parse_request_params(&request, query_str) {
        Ok(p) => p,
        Err((status, error)) => return build_json_response(status, &json!({ "error": error })),
    };

    match path {
        "/api/commute-zone" => respond_result(commute_zone::search(backend, &params)),
        "/api/route-detail" => respond_result(route_detail::detail(backend, &params)),
        "/api/portfolio" => respond_result(portfolio::portfolio(backend, &params)),
        "/api/compare" => respond_result(portfolio::compare(backend, &params)),
        "/portfolio_compare.js" => build_static_response(
            include_bytes!("../web/portfolio_compare.js"),
            "application/javascript; charset=utf-8",
        ),
        "/zone_map.js" => build_static_response(
            include_bytes!("../web/zone_map.js"),
            "application/javascript; charset=utf-8",
        ),
        "/" | "/index.html" => build_static_response(
            include_bytes!("../web/index.html"),
            "text/html; charset=utf-8",
        ),
        "/app.js" => build_static_response(
            include_bytes!("../web/app.js"),
            "application/javascript; charset=utf-8",
        ),
        "/style.css" => build_static_response(
            include_bytes!("../web/style.css"),
            "text/css; charset=utf-8",
        ),
        "/favicon.ico" => build_favicon_response(),
        "/competition.js" => build_static_response(
            include_bytes!("../web/competition.js"),
            "application/javascript; charset=utf-8",
        ),
        "/api/competition" => respond_result(competition::competition(backend, &params)),
        "/api/institution-catalog" => {
            let Some(sigungu_code) = params.get("sigungu").and_then(|s| parse_positive_u32(s))
            else {
                return build_json_response(
                    400,
                    &json!({ "error": "유효한 sigungu 코드가 필요합니다." }),
                );
            };
            let address = params.get("address").map(String::as_str);
            respond_result(backend.institution_catalog(sigungu_code, address))
        }
        "/api/institution-history" => respond_result(competition::history(backend, &params)),
        "/api/service-fields" => {
            let Some(codes) = params
                .get("codes")
                .filter(|s| s.len() <= MAX_SERVICE_FIELD_CODES_RAW_BYTES)
                .and_then(|s| {
                    s.split(',')
                        .take(81)
                        .map(parse_positive_u64)
                        .collect::<Option<Vec<_>>>()
                })
                .filter(|v| (1..=80).contains(&v.len()))
            else {
                return build_json_response(
                    400,
                    &json!({"error":"기관 코드를 1~80개 입력해 주세요."}),
                );
            };
            let fields = backend.fetch_service_fields_for_codes(&codes);
            build_json_response(
                200,
                &json!({"allFields":service::all_fields(&fields),"fieldsByCode":fields}),
            )
        }
        "/api/sigungus" => match backend.fetch_sigungus() {
            Ok(resp) => build_json_response(200, &resp),
            Err(_) => build_json_response(502, &json!({ "error": "자치구 목록 조회 실패" })),
        },
        "/api/search" => {
            let address = params
                .get("address")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty());
            let Some(address) = address else {
                return build_json_response(
                    400,
                    &json!({ "error": "address 파라미터가 필요합니다." }),
                );
            };

            let Some(sigungu_code) = params.get("sigungu").and_then(|s| parse_positive_u32(s))
            else {
                return build_json_response(
                    400,
                    &json!({ "error": "유효한 sigungu 코드가 필요합니다." }),
                );
            };

            let limit = match params.get("limit").map(|s| s.trim()) {
                None | Some("") | Some("10") => 10usize,
                Some("20") => 20usize,
                Some("30") => 30usize,
                _ => {
                    return build_json_response(
                        400,
                        &json!({ "error": "limit는 10, 20, 30 중 하나여야 합니다." }),
                    );
                }
            };

            let filters = match ProfileFilter::parse_csv(
                params.get("filters").map(String::as_str).unwrap_or(""),
            ) {
                Ok(f) => f,
                Err(msg) => {
                    return build_json_response(400, &json!({ "error": msg }));
                }
            };

            let only_2027 = match params.get("only2027").map(|s| s.trim()) {
                None | Some("") | Some("true") | Some("1") => true,
                Some("false") | Some("0") => false,
                _ => {
                    return build_json_response(
                        400,
                        &json!({ "error": "only2027은 true 또는 false여야 합니다." }),
                    );
                }
            };

            let result = if ["month", "budae", "startDate", "serviceField"]
                .iter()
                .any(|k| params.contains_key(*k))
            {
                service::SearchOpts::parse(&params).and_then(|opts| {
                    backend.search_with_opts(
                        address,
                        sigungu_code,
                        limit,
                        &filters,
                        only_2027,
                        &opts,
                    )
                })
            } else {
                backend.search(address, sigungu_code, limit, &filters, only_2027)
            };
            respond_result(result)
        }
        _ => build_json_response(404, &json!({ "error": "Not found" })),
    }
}

fn respond_result<T: serde::Serialize>(result: Result<T, SearchError>) -> Response<Vec<u8>> {
    match result {
        Ok(resp) => build_json_response(200, &resp),
        Err(SearchError::BadRequest(msg)) => build_json_response(400, &json!({ "error": msg })),
        Err(SearchError::ServiceUnavailable(msg)) => {
            build_json_response(503, &json!({ "error": msg }))
        }
        Err(SearchError::Upstream(msg)) => {
            build_json_response(502, &json!({ "error": public_upstream_error(&msg) }))
        }
    }
}

pub(crate) fn parse_request_params(
    request: &Request<Vec<u8>>,
    query_str: &str,
) -> Result<HashMap<String, String>, (u16, String)> {
    let mut params = parse_query(query_str);
    if contains_sensitive_key(&params) {
        return Err((400, SENSITIVE_QUERY_ERROR.into()));
    }
    if request.method() == Method::POST {
        validate_json_content_type(&request_headers(request.headers()))
            .map_err(|(status, msg)| (status, msg.into()))?;
        params.extend(post_params(request.body().as_slice())?);
    }
    for key in ["address", "instAddress"] {
        if let Some(value) = params.get(key) {
            service::validate_address(value).map_err(|msg| (400, msg))?;
        }
    }
    Ok(params)
}

pub(crate) fn validate_json_content_type(headers: &[Header]) -> Result<(), (u16, &'static str)> {
    let mut content_types = headers
        .iter()
        .filter(|h| h.field.as_str().eq_ignore_ascii_case("Content-Type"));
    let content_type = content_types
        .next()
        .ok_or((415, "Content-Type은 application/json이어야 합니다."))?;
    if content_types.next().is_some() {
        return Err((400, "Content-Type이 중복되었습니다."));
    }
    let raw = content_type
        .value
        .to_str()
        .map_err(|_| (415, "Content-Type은 application/json이어야 합니다."))?;
    let mut parts = raw.split(';');
    let media_type = parts.next().unwrap_or("").trim();
    if !media_type.eq_ignore_ascii_case("application/json") {
        return Err((415, "Content-Type은 application/json이어야 합니다."));
    }
    let mut seen_charset = false;
    for param in parts {
        let Some((name, value)) = param.trim().split_once('=') else {
            return Err((415, "Content-Type은 application/json이어야 합니다."));
        };
        if !name.trim().eq_ignore_ascii_case("charset") || seen_charset {
            return Err((415, "Content-Type은 application/json이어야 합니다."));
        }
        seen_charset = true;
        let value = value.trim();
        let unquoted = value
            .strip_prefix('"')
            .and_then(|v| v.strip_suffix('"'))
            .unwrap_or(value);
        if !unquoted.eq_ignore_ascii_case("utf-8") {
            return Err((415, "Content-Type은 application/json이어야 합니다."));
        }
    }
    Ok(())
}

pub(crate) fn post_params(reader: impl Read) -> Result<HashMap<String, String>, (u16, String)> {
    let mut bytes = Vec::new();
    reader
        .take((MAX_POST_BODY_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| (400, "요청 본문을 읽을 수 없습니다.".into()))?;
    if bytes.len() > MAX_POST_BODY_BYTES {
        return Err((413, "요청 본문이 너무 큽니다.".into()));
    }
    let mut params = HashMap::new();
    merge_json_body(&mut params, &bytes).map_err(|msg| (400, msg))?;
    Ok(params)
}

fn merge_json_body(params: &mut HashMap<String, String>, bytes: &[u8]) -> Result<(), String> {
    use serde_json::Value;
    let object: serde_json::Map<String, Value> =
        serde_json::from_slice(bytes).map_err(|_| "JSON 객체가 필요합니다.")?;
    if object.len() > MAX_JSON_KEYS {
        return Err(format!(
            "요청 필드가 너무 많습니다 (최대 {MAX_JSON_KEYS}개)."
        ));
    }
    for (key, value) in object {
        if key.len() > 64 {
            return Err("요청 필드 이름이 너무 깁니다.".into());
        }
        if matches!(
            key.as_str(),
            "address" | "instAddress" | "name" | "workplaceNote"
        ) && !value.is_string()
            && !value.is_null()
        {
            return Err("주소와 기관명은 문자열이어야 합니다.".into());
        }
        let text = match value {
            Value::Null => continue,
            Value::String(s) => s,
            Value::Number(n) => n.to_string(),
            Value::Bool(b) => b.to_string(),
            Value::Array(values) => {
                if values.len() > MAX_JSON_ARRAY_ITEMS {
                    return Err(format!(
                        "배열 항목이 너무 많습니다 (최대 {MAX_JSON_ARRAY_ITEMS}개)."
                    ));
                }
                let mut parts = Vec::with_capacity(values.len());
                for value in values {
                    match value {
                        Value::String(s) if s.is_empty() => (),
                        Value::String(s) => parts.push(s),
                        Value::Number(n) => parts.push(n.to_string()),
                        _ => return Err("문자열 또는 숫자 배열이 필요합니다.".into()),
                    }
                }
                parts.join(",")
            }
            _ => return Err("지원하지 않는 JSON 값입니다.".into()),
        };
        if text.len() > MAX_PARAM_VALUE_BYTES {
            return Err(format!(
                "요청 값이 너무 깁니다 (최대 {MAX_PARAM_VALUE_BYTES}바이트)."
            ));
        }
        if !text.is_empty() || key == "sigungus" {
            params.insert(key, text);
        }
    }
    Ok(())
}

fn parse_query(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (percent_decode(k), percent_decode(v)),
            None => (percent_decode(pair), String::new()),
        };
        if !k.is_empty() {
            if k == "filters" {
                map.entry(k)
                    .and_modify(|existing: &mut String| {
                        if !existing.is_empty() && !v.is_empty() {
                            existing.push(',');
                        }
                        existing.push_str(&v);
                    })
                    .or_insert(v);
            } else {
                map.insert(k, v);
            }
        }
    }
    map
}

pub(crate) fn add_header(resp: &mut Response<Vec<u8>>, name: &str, value: &str) {
    let name = HeaderName::from_bytes(name.as_bytes()).expect("valid header name");
    let value = HeaderValue::from_str(value).expect("valid header value");
    resp.headers_mut().insert(name, value);
}

fn apply_common_headers(resp: &mut Response<Vec<u8>>, csp: &str) {
    add_header(resp, "X-Content-Type-Options", "nosniff");
    add_header(resp, "Referrer-Policy", "no-referrer");
    add_header(resp, "Cross-Origin-Resource-Policy", "same-origin");
    add_header(resp, "X-Frame-Options", "DENY");
    add_header(resp, "Content-Security-Policy", csp);
}

fn build_static_response(embedded: &'static [u8], content_type: &str) -> Response<Vec<u8>> {
    let mut resp = Response::new(embedded.to_vec());
    add_header(&mut resp, "Content-Type", content_type);
    add_header(&mut resp, "Cache-Control", "no-cache");
    let csp = if content_type.starts_with("text/html") {
        HTML_CSP
    } else {
        NON_HTML_CSP
    };
    apply_common_headers(&mut resp, csp);
    resp
}

fn build_favicon_response() -> Response<Vec<u8>> {
    let mut resp = Response::new(Vec::new());
    *resp.status_mut() = StatusCode::NO_CONTENT;
    add_header(&mut resp, "Cache-Control", "no-cache");
    apply_common_headers(&mut resp, NON_HTML_CSP);
    resp
}

pub(crate) fn build_json_response<T: serde::Serialize>(
    status: u16,
    payload: &T,
) -> Response<Vec<u8>> {
    let body = serde_json::to_vec(payload)
        .unwrap_or_else(|_| br#"{"error":"serialization failed"}"#.to_vec());
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::from_u16(status).expect("valid status");
    add_header(&mut resp, "Content-Type", "application/json; charset=utf-8");
    apply_common_headers(&mut resp, NON_HTML_CSP);
    add_header(&mut resp, "Cache-Control", "no-store");
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::IpAddr;

    fn hdr(name: &str, value: &str) -> Header {
        Header {
            field: HeaderName::from_bytes(name.as_bytes()).unwrap(),
            value: HeaderValue::from_str(value).unwrap(),
        }
    }

    fn header_value<'a>(headers: &'a HeaderMap, name: &'static str) -> Option<&'a str> {
        headers.get(name).and_then(|value| value.to_str().ok())
    }

    #[test]
    fn bind_and_port_parsing_enforces_loopback_and_u16() {
        assert_eq!(parse_port(None).unwrap(), DEFAULT_PORT);
        assert_eq!(parse_port(Some("8080")).unwrap(), 8080);
        assert_eq!(parse_port(Some(" 80 ")).unwrap(), 80);
        assert_eq!(parse_port(Some("65535")).unwrap(), 65535);
        for bad in ["", " ", "abc", "-1", "65536", "8770:80"] {
            assert!(parse_port(Some(bad)).is_err(), "expected err for {bad:?}");
        }

        let addr = loopback_bind_addr(8770);
        assert_eq!(addr.ip(), IpAddr::V4(Ipv4Addr::LOCALHOST));
        assert!(addr.ip().is_loopback());
        assert_eq!(addr.port(), 8770);
    }

    #[test]
    fn host_validation_accepts_only_loopback_for_bound_port() {
        assert_eq!(
            validate_host(&[hdr("Host", "127.0.0.1:8770")], 8770).as_deref(),
            Some("127.0.0.1:8770")
        );
        assert_eq!(
            validate_host(&[hdr("Host", "localhost:8770")], 8770).as_deref(),
            Some("localhost:8770")
        );
        assert_eq!(
            validate_host(&[hdr("Host", "LOCALHOST:8770")], 8770).as_deref(),
            Some("localhost:8770")
        );
        for invalid in [
            "127.0.0.1",
            "localhost",
            "127.0.0.1:80",
            "127.0.0.1:9999",
            "evil.example:8770",
            "[::1]:8770",
            "0.0.0.0:8770",
            "",
        ] {
            assert!(
                validate_host(&[hdr("Host", invalid)], 8770).is_none(),
                "expected invalid host: {invalid:?}"
            );
        }
        assert!(validate_host(&[], 8770).is_none());
        assert!(validate_host(
            &[hdr("Host", "127.0.0.1:8770"), hdr("Host", "evil.example")],
            8770
        )
        .is_none());

        assert_eq!(
            validate_host(&[hdr("Host", "127.0.0.1")], 80).as_deref(),
            Some("127.0.0.1")
        );
        assert_eq!(
            validate_host(&[hdr("Host", "localhost")], 80).as_deref(),
            Some("localhost")
        );
        assert_eq!(
            validate_host(&[hdr("Host", "127.0.0.1:80")], 80).as_deref(),
            Some("127.0.0.1:80")
        );
        assert_eq!(
            validate_host(&[hdr("Host", "localhost:80")], 80).as_deref(),
            Some("localhost:80")
        );
        assert!(validate_host(&[hdr("Host", "evil.example")], 80).is_none());
    }

    #[test]
    fn api_origin_and_fetch_metadata_policy() {
        let host = "localhost:18821";
        let local = hdr("Referer", "http://localhost:18821/compare?q=1");
        let other = hdr("Referer", "http://example.org/");
        assert!(validate_api_origin(std::slice::from_ref(&local), host));
        assert!(!validate_api_origin(std::slice::from_ref(&other), host));
        assert!(!validate_api_origin(&[local, other], host));
        assert!(!validate_api_origin(
            &[
                hdr("Origin", "http://localhost:18821"),
                hdr("Referer", "http://localhost:188210/")
            ],
            host
        ));
        assert!(validate_api_origin(&[], "127.0.0.1:8770"));
        assert!(validate_api_origin(
            &[hdr("Sec-Fetch-Site", "same-origin")],
            "127.0.0.1:8770"
        ));
        assert!(validate_api_origin(
            &[hdr("Sec-Fetch-Site", "none")],
            "127.0.0.1:8770"
        ));
        assert!(validate_api_origin(
            &[
                hdr("Sec-Fetch-Site", "same-origin"),
                hdr("Origin", "http://127.0.0.1:8770"),
            ],
            "127.0.0.1:8770"
        ));
        assert!(validate_api_origin(
            &[hdr("Origin", "http://localhost:8770")],
            "localhost:8770"
        ));
        assert!(validate_api_origin(
            &[hdr("Origin", "http://127.0.0.1")],
            "127.0.0.1"
        ));
        assert!(validate_api_origin(
            &[
                hdr("Origin", "http://127.0.0.1"),
                hdr("Referer", "http://127.0.0.1/compare?tab=portfolio"),
            ],
            "127.0.0.1:80"
        ));
        assert!(validate_api_origin(
            &[
                hdr("Origin", "http://localhost"),
                hdr("Referer", "http://localhost/"),
            ],
            "localhost:80"
        ));

        for bad_site in ["cross-site", "same-site", "", "SAME-ORIGIN"] {
            assert!(
                !validate_api_origin(&[hdr("Sec-Fetch-Site", bad_site)], "127.0.0.1:8770"),
                "expected rejection for Sec-Fetch-Site: {bad_site:?}"
            );
        }
        assert!(!validate_api_origin(
            &[
                hdr("Sec-Fetch-Site", "same-origin"),
                hdr("Sec-Fetch-Site", "cross-site"),
            ],
            "127.0.0.1:8770"
        ));
        assert!(!validate_api_origin(
            &[
                hdr("Sec-Fetch-Site", "same-origin"),
                hdr("Sec-Fetch-Site", "same-origin"),
            ],
            "127.0.0.1:8770"
        ));
        assert!(!validate_api_origin(
            &[
                hdr("Sec-Fetch-Site", "same-origin"),
                hdr("Sec-Fetch-Site", "none"),
            ],
            "127.0.0.1:8770"
        ));

        for bad_origin in [
            "http://localhost:8770",
            "https://127.0.0.1:8770",
            "http://127.0.0.1:8770/",
            "http://evil.example",
            "null",
            "",
        ] {
            assert!(
                !validate_api_origin(&[hdr("Origin", bad_origin)], "127.0.0.1:8770"),
                "expected rejection for Origin: {bad_origin:?}"
            );
        }
        assert!(!validate_api_origin(
            &[
                hdr("Origin", "http://127.0.0.1:8770"),
                hdr("Origin", "http://evil.example"),
            ],
            "127.0.0.1:8770"
        ));
        assert!(!validate_api_origin(
            &[
                hdr("Sec-Fetch-Site", "cross-site"),
                hdr("Origin", "http://127.0.0.1:8770"),
            ],
            "127.0.0.1:8770"
        ));

        // REQUIRE_SAME_ORIGIN strict mode
        let strict_host = "127.0.0.1:8770";
        assert!(!validate_api_origin_policy(&[], strict_host, true));
        assert!(!validate_api_origin_policy(
            &[hdr("Sec-Fetch-Site", "none")],
            strict_host,
            true
        ));
        assert!(validate_api_origin_policy(
            &[hdr("Sec-Fetch-Site", "same-origin")],
            strict_host,
            true
        ));
        assert!(validate_api_origin_policy(
            &[hdr("Origin", "http://127.0.0.1:8770")],
            strict_host,
            true
        ));
        assert!(validate_api_origin_policy(
            &[hdr("Referer", "http://127.0.0.1:8770/compare")],
            strict_host,
            true
        ));
    }

    #[test]
    fn request_target_length_boundary() {
        let exact = format!("/{}", "a".repeat(MAX_REQUEST_TARGET_BYTES - 1));
        assert_eq!(exact.len(), MAX_REQUEST_TARGET_BYTES);
        assert!(!is_request_target_too_long(&exact));

        let too_long = format!("/{}", "a".repeat(MAX_REQUEST_TARGET_BYTES));
        assert_eq!(too_long.len(), MAX_REQUEST_TARGET_BYTES + 1);
        assert!(is_request_target_too_long(&too_long));
    }

    #[test]
    fn response_headers_match_security_policy() {
        let html = build_static_response(b"<!doctype html>", "text/html; charset=utf-8");
        assert_eq!(html.status(), StatusCode::OK);
        assert_eq!(
            header_value(html.headers(), "Content-Type"),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(
            header_value(html.headers(), "X-Content-Type-Options"),
            Some("nosniff")
        );
        assert_eq!(
            header_value(html.headers(), "Referrer-Policy"),
            Some("no-referrer")
        );
        assert_eq!(
            header_value(html.headers(), "Cross-Origin-Resource-Policy"),
            Some("same-origin")
        );
        assert_eq!(
            header_value(html.headers(), "X-Frame-Options"),
            Some("DENY")
        );
        assert_eq!(
            header_value(html.headers(), "Content-Security-Policy"),
            Some(HTML_CSP)
        );
        assert_eq!(
            header_value(html.headers(), "Cache-Control"),
            Some("no-cache")
        );

        for (body, content_type) in [
            (
                b"console.log(1);".as_slice(),
                "application/javascript; charset=utf-8",
            ),
            (b"body{color:#000}".as_slice(), "text/css; charset=utf-8"),
        ] {
            let asset = build_static_response(body, content_type);
            assert_eq!(
                header_value(asset.headers(), "X-Content-Type-Options"),
                Some("nosniff")
            );
            assert_eq!(
                header_value(asset.headers(), "Referrer-Policy"),
                Some("no-referrer")
            );
            assert_eq!(
                header_value(asset.headers(), "Cross-Origin-Resource-Policy"),
                Some("same-origin")
            );
            assert_eq!(
                header_value(asset.headers(), "X-Frame-Options"),
                Some("DENY")
            );
            assert_eq!(
                header_value(asset.headers(), "Content-Security-Policy"),
                Some(NON_HTML_CSP)
            );
            assert_eq!(
                header_value(asset.headers(), "Cache-Control"),
                Some("no-cache")
            );
        }

        let fav = build_favicon_response();
        assert_eq!(fav.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            header_value(fav.headers(), "Cache-Control"),
            Some("no-cache")
        );
        assert_eq!(
            header_value(fav.headers(), "X-Content-Type-Options"),
            Some("nosniff")
        );
        assert_eq!(
            header_value(fav.headers(), "Referrer-Policy"),
            Some("no-referrer")
        );
        assert_eq!(
            header_value(fav.headers(), "Cross-Origin-Resource-Policy"),
            Some("same-origin")
        );
        assert_eq!(header_value(fav.headers(), "X-Frame-Options"), Some("DENY"));
        assert_eq!(
            header_value(fav.headers(), "Content-Security-Policy"),
            Some(NON_HTML_CSP)
        );

        let api = build_json_response(200, &json!({ "ok": true }));
        assert_eq!(api.status(), StatusCode::OK);
        assert_eq!(
            header_value(api.headers(), "Content-Type"),
            Some("application/json; charset=utf-8")
        );
        assert_eq!(
            header_value(api.headers(), "X-Content-Type-Options"),
            Some("nosniff")
        );
        assert_eq!(
            header_value(api.headers(), "Referrer-Policy"),
            Some("no-referrer")
        );
        assert_eq!(
            header_value(api.headers(), "Cross-Origin-Resource-Policy"),
            Some("same-origin")
        );
        assert_eq!(header_value(api.headers(), "X-Frame-Options"), Some("DENY"));
        assert_eq!(
            header_value(api.headers(), "Content-Security-Policy"),
            Some(NON_HTML_CSP)
        );
        assert_eq!(
            header_value(api.headers(), "Cache-Control"),
            Some("no-store")
        );
    }

    #[test]
    fn public_upstream_error_strips_raw_details() {
        assert_eq!(
            public_upstream_error("기준 주소 조회 실패: http error: dns failed"),
            "기준 주소 조회 실패"
        );
        assert_eq!(
            public_upstream_error("2027 티오 목록 조회 실패: timeout"),
            "2027 티오 목록 조회 실패"
        );
        assert_eq!(
            public_upstream_error("기관 목록 조회 실패: io: connection refused"),
            "기관 목록 조회 실패"
        );
        assert_eq!(
            public_upstream_error("모집 자료 조회 실패: 모든 지역·연도 실패"),
            "모집 자료 조회 실패"
        );
        assert_eq!(
            public_upstream_error("모집 자료 형식 오류: expected value at line 1"),
            "모집 자료 형식 오류"
        );
        assert_eq!(
            public_upstream_error("institutions page 2 fetch failed: http error: reset"),
            "외부 데이터 조회 실패"
        );
    }

    #[test]
    fn json_params_override_query_and_bound_body_and_collections() {
        let mut p = parse_query("limit=10&month=4");
        merge_json_body(
            &mut p,
            br#"{"limit":20,"only2027":true,"filters":["a","b",3],"month":null}"#.as_slice(),
        )
        .unwrap();
        assert_eq!(
            [&p["limit"], &p["only2027"], &p["filters"], &p["month"]].map(String::as_str),
            ["20", "true", "a,b,3", "4"]
        );
        assert!(post_params(b"".as_slice()).is_err());
        assert!(merge_json_body(&mut p, b"[]".as_slice()).is_err());
        assert_eq!(
            post_params(vec![32; 32769].as_slice()).unwrap_err(),
            (413, "요청 본문이 너무 큽니다.".to_string())
        );

        // Enforce JSON key count, array item count, and param value length caps.
        let mut too_many_keys = serde_json::Map::new();
        for i in 0..=MAX_JSON_KEYS {
            too_many_keys.insert(format!("k{i}"), json!("v"));
        }
        assert!(merge_json_body(&mut p, &serde_json::to_vec(&too_many_keys).unwrap()).is_err());

        let too_many_items = json!({"codes": vec![1; MAX_JSON_ARRAY_ITEMS + 1]});
        assert!(merge_json_body(&mut p, &serde_json::to_vec(&too_many_items).unwrap()).is_err());

        let too_long_val = json!({"sigungu": "1".repeat(MAX_PARAM_VALUE_BYTES + 1)});
        assert!(merge_json_body(&mut p, &serde_json::to_vec(&too_long_val).unwrap()).is_err());
    }

    #[test]
    fn sensitive_query_guard_ignores_case_and_encoded_keys() {
        // PII keys must be rejected regardless of case or percent-encoding tricks.
        assert!(has_sensitive_query_key("Address=11680"));
        assert!(has_sensitive_query_key("MYSTACK=3"));
        assert!(has_sensitive_query_key("Filters=mental"));
        assert!(has_sensitive_query_key("INSTADDRESS=x"));
        assert!(has_sensitive_query_key("ad%64ress=%EC%84%9C%EC%9A%B8"));
        assert!(has_sensitive_query_key("sigungu=11680&MyStack=1"));
        assert!(!has_sensitive_query_key("sigungu=11680&year=2026"));

        let backend = Backend::new(KakaoKey::from_option(None));
        let request = Request::builder()
            .method(Method::GET)
            .uri("/api/competition?sigungu=11680&Address=%EC%84%9C%EC%9A%B8")
            .header("Host", "127.0.0.1:8770")
            .body(Vec::new())
            .unwrap();
        let response = handle_request_with_policy(request, &backend, 8770, false);
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn handle_request_enforces_host_origin_methods_pii_content_type_and_fail_closed() {
        let backend = Backend::new(KakaoKey::from_option(None));
        let request = |uri: &str, host: &str, origin: Option<&str>, body: &[u8]| {
            let mut builder = Request::builder()
                .method(if body.is_empty() {
                    Method::GET
                } else {
                    Method::POST
                })
                .uri(uri)
                .header("host", host);
            if let Some(origin) = origin {
                builder = builder.header("origin", origin);
            }
            if !body.is_empty() {
                builder = builder.header("content-type", "application/json");
            }
            builder.body(body.to_vec()).unwrap()
        };

        assert_eq!(
            handle_request(request("/", "evil.example", None, b""), &backend, 8770).status(),
            StatusCode::FORBIDDEN
        );
        let abs_uri = handle_request(
            request(
                "http://evil.example/api/sigungus",
                "127.0.0.1:8770",
                None,
                b"",
            ),
            &backend,
            8770,
        );
        assert_eq!(abs_uri.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            header_value(abs_uri.headers(), "Cache-Control"),
            Some("no-store")
        );
        let bare_api_cross = handle_request(
            request("/api", "127.0.0.1:8770", Some("http://evil.example"), b""),
            &backend,
            8770,
        );
        assert_eq!(bare_api_cross.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            header_value(bare_api_cross.headers(), "Cache-Control"),
            Some("no-store")
        );
        let long = format!("/{}", "a".repeat(MAX_REQUEST_TARGET_BYTES));
        assert_eq!(
            handle_request(request(&long, "localhost:8770", None, b""), &backend, 8770).status(),
            StatusCode::URI_TOO_LONG
        );
        assert_eq!(
            handle_request(
                request(
                    "/api/search",
                    "localhost:8770",
                    Some("http://evil.example"),
                    r#"{"address":"서울","sigungu":"11680"}"#.as_bytes()
                ),
                &backend,
                8770
            )
            .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            handle_request(request("/", "localhost:8770", None, b""), &backend, 8770).status(),
            StatusCode::OK
        );

        // Fail-closed 503 when Kakao REST key is absent across all address-bearing endpoints.
        for (path, body) in [
            (
                "/api/search",
                r#"{"address":"서울","sigungu":"11680"}"#.as_bytes(),
            ),
            (
                "/api/commute-zone",
                r#"{"address":"서울","sigungus":"11680"}"#.as_bytes(),
            ),
            (
                "/api/route-detail",
                r#"{"address":"서울","instAddress":"강남"}"#.as_bytes(),
            ),
            (
                "/api/competition",
                r#"{"sigungu":"11680","address":"서울"}"#.as_bytes(),
            ),
            (
                "/api/institution-catalog",
                r#"{"sigungu":"11680","address":"서울"}"#.as_bytes(),
            ),
            (
                "/api/portfolio",
                r#"{"sigungu":"11680","address":"서울"}"#.as_bytes(),
            ),
            (
                "/api/compare",
                r#"{"targets":"11680:40002830","address":"서울"}"#.as_bytes(),
            ),
        ] {
            let response =
                handle_request(request(path, "localhost:8770", None, body), &backend, 8770);
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE, "{path}");
            assert!(String::from_utf8_lossy(response.body()).contains("KAKAO_REST_KEY"));
        }

        // POST-only PII endpoints reject GET with 405; hybrid endpoints reject PII query strings with 400.
        for post_only in ["/api/search", "/api/commute-zone", "/api/route-detail"] {
            assert_eq!(
                handle_request(
                    request(post_only, "localhost:8770", None, b""),
                    &backend,
                    8770
                )
                .status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "{post_only}"
            );
        }
        for pii_query in [
            "/api/competition?sigungu=11680&address=%EC%84%9C%EC%9A%B8",
            "/api/competition?sigungu=11680&filters=mental",
            "/api/competition?sigungu=11680&myStack=2",
            "/api/institution-catalog?sigungu=11680&address=%EC%84%9C%EC%9A%B8",
            "/api/portfolio?sigungu=11680&address=%EC%84%9C%EC%9A%B8",
            "/api/compare?targets=11680:40002830&address=%EC%84%9C%EC%9A%B8",
        ] {
            assert_eq!(
                handle_request(
                    request(pii_query, "localhost:8770", None, b""),
                    &backend,
                    8770
                )
                .status(),
                StatusCode::BAD_REQUEST,
                "{pii_query}"
            );
        }
        // Even POST requests must not pass PII in the URL query string.
        assert_eq!(
            handle_request(
                request(
                    "/api/search?address=%EC%84%9C%EC%9A%B8",
                    "localhost:8770",
                    None,
                    br#"{"sigungu":"11680"}"#
                ),
                &backend,
                8770
            )
            .status(),
            StatusCode::BAD_REQUEST
        );
        // PII query strings are rejected with 400 before method validation on POST-only paths.
        assert_eq!(
            handle_request(
                request(
                    "/api/search?address=%EC%84%9C%EC%9A%B8",
                    "localhost:8770",
                    None,
                    b""
                ),
                &backend,
                8770
            )
            .status(),
            StatusCode::BAD_REQUEST
        );
        // GET requests carrying a body are rejected with 400.
        let get_with_body = Request::builder()
            .method(Method::GET)
            .uri("/api/sigungus")
            .header("host", "localhost:8770")
            .body(b"unexpected".to_vec())
            .unwrap();
        assert_eq!(
            handle_request(get_with_body, &backend, 8770).status(),
            StatusCode::BAD_REQUEST
        );

        // Strict POST Content-Type checks: missing / form-urlencoded / bad charset -> 415, duplicate -> 400.
        for ct in [
            None,
            Some("application/x-www-form-urlencoded"),
            Some("text/plain"),
            Some("application/json; charset=iso-8859-1"),
            Some("application/json; foo=bar"),
        ] {
            let mut b = Request::builder()
                .method(Method::POST)
                .uri("/api/search")
                .header("host", "localhost:8770");
            if let Some(ct) = ct {
                b = b.header("content-type", ct);
            }
            let resp = handle_request(b.body(b"{}".to_vec()).unwrap(), &backend, 8770);
            assert_eq!(
                resp.status(),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "ct={ct:?}"
            );
        }
        let dup_ct = Request::builder()
            .method(Method::POST)
            .uri("/api/search")
            .header("host", "localhost:8770")
            .header("content-type", "application/json")
            .header("content-type", "application/json")
            .body(b"{}".to_vec())
            .unwrap();
        assert_eq!(
            handle_request(dup_ct, &backend, 8770).status(),
            StatusCode::BAD_REQUEST
        );

        let valid_charset = Request::builder()
            .method(Method::POST)
            .uri("/api/search")
            .header("host", "localhost:8770")
            .header("content-type", "application/json; charset=\"UTF-8\"")
            .body(b"{}".to_vec())
            .unwrap();
        let resp = handle_request(valid_charset, &backend, 8770);
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert!(String::from_utf8_lossy(resp.body()).contains("address 파라미터가 필요합니다"));

        // Institution catalog validates sigungu on GET and POST, and REQUIRE_SAME_ORIGIN blocks headerless API calls.
        assert_eq!(
            handle_request_with_policy(
                request(
                    "/api/institution-catalog?sigungu=0",
                    "127.0.0.1:8770",
                    None,
                    b""
                ),
                &backend,
                8770,
                true
            )
            .status(),
            StatusCode::FORBIDDEN
        );
        for req in [
            request(
                "/api/institution-catalog?sigungu=0",
                "127.0.0.1:8770",
                Some("http://127.0.0.1:8770"),
                b"",
            ),
            request(
                "/api/institution-catalog",
                "127.0.0.1:8770",
                Some("http://127.0.0.1:8770"),
                br#"{"sigungu":0}"#,
            ),
        ] {
            let resp = handle_request_with_policy(req, &backend, 8770, true);
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
            assert!(
                String::from_utf8_lossy(resp.body()).contains("유효한 sigungu 코드가 필요합니다")
            );
        }

        // /api/service-fields bounds
        assert_eq!(
            handle_request(
                request(
                    &format!("/api/service-fields?codes={}", "1,".repeat(81)),
                    "localhost:8770",
                    None,
                    b""
                ),
                &backend,
                8770
            )
            .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            handle_request(
                request(
                    "/api/service-fields?codes=%2B123",
                    "localhost:8770",
                    None,
                    b""
                ),
                &backend,
                8770
            )
            .status(),
            StatusCode::BAD_REQUEST
        );

        // parse_bool_env check
        assert_eq!(parse_bool_env("FLAG", None), Ok(false));
        assert_eq!(parse_bool_env("FLAG", Some("0")), Ok(false));
        assert_eq!(parse_bool_env("FLAG", Some("1")), Ok(true));
        assert_eq!(parse_bool_env("FLAG", Some(" True ")), Ok(true));
        assert!(parse_bool_env("REQUIRE_SAME_ORIGIN", Some("yes")).is_err());
    }

    #[test]
    fn hardening_guards_duplicate_fetch_site_allow_header_strict_digits_and_favicon_cache() {
        assert!(!validate_api_origin_policy(
            &[
                hdr("Sec-Fetch-Site", "same-origin"),
                hdr("Sec-Fetch-Site", "same-origin"),
            ],
            "127.0.0.1:8770",
            false
        ));
        assert!(!validate_api_origin_policy(
            &[
                hdr("Sec-Fetch-Site", "same-origin"),
                hdr("Sec-Fetch-Site", "none"),
            ],
            "127.0.0.1:8770",
            true
        ));

        let backend = Backend::new(KakaoKey::from_option(None));

        // Duplicate Sec-Fetch-Site rejected with 403
        let dup_site_req = Request::builder()
            .method(Method::GET)
            .uri("/api/sigungus")
            .header("Host", "127.0.0.1:8770")
            .header("Sec-Fetch-Site", "same-origin")
            .header("Sec-Fetch-Site", "same-origin")
            .body(Vec::new())
            .unwrap();
        assert_eq!(
            handle_request(dup_site_req, &backend, 8770).status(),
            StatusCode::FORBIDDEN
        );

        // /api/search rejects sigungu=0 and leading '+' sigungu
        for body in [
            br#"{"address":"x","sigungu":0}"#.as_slice(),
            br#"{"address":"x","sigungu":"+11680"}"#.as_slice(),
        ] {
            let req = Request::builder()
                .method(Method::POST)
                .uri("/api/search")
                .header("Host", "127.0.0.1:8770")
                .header("Content-Type", "application/json")
                .body(body.to_vec())
                .unwrap();
            let resp = handle_request(req, &backend, 8770);
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
            assert!(
                String::from_utf8_lossy(resp.body()).contains("유효한 sigungu 코드가 필요합니다.")
            );
        }

        // /api/service-fields rejects leading '+' codes
        let fields_plus = Request::builder()
            .method(Method::GET)
            .uri("/api/service-fields?codes=%2B12345")
            .header("Host", "127.0.0.1:8770")
            .body(Vec::new())
            .unwrap();
        assert_eq!(
            handle_request(fields_plus, &backend, 8770).status(),
            StatusCode::BAD_REQUEST
        );

        // 405 on POST-only route includes Allow: POST
        let method_post_only = Request::builder()
            .method(Method::DELETE)
            .uri("/api/search")
            .header("Host", "127.0.0.1:8770")
            .body(Vec::new())
            .unwrap();
        let resp_post_only = handle_request(method_post_only, &backend, 8770);
        assert_eq!(resp_post_only.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(
            header_value(resp_post_only.headers(), "allow"),
            Some("POST")
        );
        assert_eq!(
            header_value(resp_post_only.headers(), "x-content-type-options"),
            Some("nosniff")
        );

        // 405 on GET+POST route includes Allow: GET, POST
        let method_get_post = Request::builder()
            .method(Method::DELETE)
            .uri("/api/competition")
            .header("Host", "127.0.0.1:8770")
            .body(Vec::new())
            .unwrap();
        let resp_get_post = handle_request(method_get_post, &backend, 8770);
        assert_eq!(resp_get_post.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(
            header_value(resp_get_post.headers(), "allow"),
            Some("GET, POST")
        );

        // 405 on GET-only route includes Allow: GET
        let method_get_only = Request::builder()
            .method(Method::POST)
            .uri("/api/sigungus")
            .header("Host", "127.0.0.1:8770")
            .header("Content-Type", "application/json")
            .body(b"{}".to_vec())
            .unwrap();
        let resp_get_only = handle_request(method_get_only, &backend, 8770);
        assert_eq!(resp_get_only.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(header_value(resp_get_only.headers(), "allow"), Some("GET"));

        // /favicon.ico includes Cache-Control: no-cache and security headers
        let favicon = Request::builder()
            .method(Method::GET)
            .uri("/favicon.ico")
            .header("Host", "127.0.0.1:8770")
            .body(Vec::new())
            .unwrap();
        let resp_favicon = handle_request(favicon, &backend, 8770);
        assert_eq!(resp_favicon.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            header_value(resp_favicon.headers(), "cache-control"),
            Some("no-cache")
        );
        assert_eq!(
            header_value(resp_favicon.headers(), "content-security-policy"),
            Some(NON_HTML_CSP)
        );
    }

    #[test]
    fn non_origin_form_target_and_bare_api_origin_enforcement() {
        let backend = Backend::new(KakaoKey::from_option(None));

        for target in ["http://evil.example/api/sigungus", "*"] {
            let req = Request::builder()
                .method(Method::GET)
                .uri(target)
                .header("Host", "127.0.0.1:8770")
                .body(Vec::new())
                .unwrap();
            let resp = handle_request(req, &backend, 8770);
            assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{target}");
            assert_eq!(
                String::from_utf8_lossy(resp.body()),
                r#"{"error":"Forbidden"}"#
            );
        }

        let bare_bad_origin = Request::builder()
            .method(Method::GET)
            .uri("/api")
            .header("Host", "127.0.0.1:8770")
            .header("Origin", "http://evil.example")
            .body(Vec::new())
            .unwrap();
        assert_eq!(
            handle_request(bare_bad_origin, &backend, 8770).status(),
            StatusCode::FORBIDDEN
        );

        let bare_cross_site = Request::builder()
            .method(Method::GET)
            .uri("/api")
            .header("Host", "127.0.0.1:8770")
            .header("Sec-Fetch-Site", "cross-site")
            .body(Vec::new())
            .unwrap();
        assert_eq!(
            handle_request(bare_cross_site, &backend, 8770).status(),
            StatusCode::FORBIDDEN
        );

        let bare_query_bad_origin = Request::builder()
            .method(Method::GET)
            .uri("/api?x=1")
            .header("Host", "127.0.0.1:8770")
            .header("Origin", "http://evil.example")
            .body(Vec::new())
            .unwrap();
        assert_eq!(
            handle_request(bare_query_bad_origin, &backend, 8770).status(),
            StatusCode::FORBIDDEN
        );

        let bare_valid = Request::builder()
            .method(Method::GET)
            .uri("/api")
            .header("Host", "127.0.0.1:8770")
            .header("Origin", "http://127.0.0.1:8770")
            .body(Vec::new())
            .unwrap();
        assert_eq!(
            handle_request(bare_valid, &backend, 8770).status(),
            StatusCode::NOT_FOUND
        );
    }
}
