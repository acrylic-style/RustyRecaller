use std::time::{Duration, Instant};

use reqwest::{header, redirect::Policy, Client, Method, Url};
use serde::{Deserialize, Serialize};
use tauri::State;

const SYNC_UPLOAD_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

pub fn client() -> reqwest::Result<Client> {
    Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
}

#[derive(Deserialize)]
pub struct ApiRequest {
    url: String,
    request_id: String,
    method: String,
    authorization: Option<String>,
    body: Option<String>,
}

#[derive(Serialize)]
pub struct ApiResponse {
    request_id: String,
    status: u16,
    body: String,
}

#[tauri::command]
pub async fn api_request(
    client: State<'_, Client>,
    request: ApiRequest,
) -> Result<ApiResponse, String> {
    let url = Url::parse(&request.url).map_err(|_| "Invalid API URL.")?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && local))
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("The API requires HTTPS outside localhost.".into());
    }
    let method = match request.method.as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        _ => return Err("Unsupported API method.".into()),
    };
    let started = Instant::now();
    let route = match url.path() {
        "/v1/sync/changes" => "/v1/sync/changes",
        path if path.starts_with("/v1/auth/") => "/v1/auth/*",
        path if path.starts_with("/v1/ai/") => "/v1/ai/*",
        _ => "API",
    };
    let sync_upload = method == Method::POST && route == "/v1/sync/changes";
    let target = format!("{method} {route}");
    let mut request_id = request.request_id;
    let describe = |reason: &str, id: &str| {
        format!(
            "{reason} ({target}, {} ms, request {id})",
            started.elapsed().as_millis()
        )
    };
    let mut outgoing = client
        .request(method, url)
        .header("X-Request-Id", request_id.as_str());
    if sync_upload {
        outgoing = outgoing.timeout(SYNC_UPLOAD_TIMEOUT);
    }
    if let Some(authorization) = request.authorization {
        outgoing = outgoing.header(header::AUTHORIZATION, authorization);
    }
    if let Some(body) = request.body {
        outgoing = outgoing
            .header(header::CONTENT_TYPE, "application/json")
            .body(body);
    }
    let mut response = outgoing.send().await.map_err(|error| {
        let reason = if error.is_timeout() {
            "API timed out waiting for response headers"
        } else if error.is_connect() {
            "API connection failed during DNS, TCP or TLS setup"
        } else {
            "API request failed before response headers"
        };
        describe(reason, &request_id)
    })?;
    let status = response.status();
    if let Some(id) = response
        .headers()
        .get("X-Request-Id")
        .and_then(|value| value.to_str().ok())
        .filter(|id| {
            id.len() == 36
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
        })
    {
        request_id = id.to_owned();
    }
    if status.is_redirection() {
        return Err(describe("The API redirected the request", &request_id));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| {
        let reason = if error.is_timeout() {
            "API timed out reading response body"
        } else {
            "API response body interrupted"
        };
        describe(reason, &request_id)
    })? {
        if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err(describe(
                "API response exceeded the download limit",
                &request_id,
            ));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(ApiResponse {
        status: status.as_u16(),
        body: String::from_utf8(body).map_err(|_| describe("Invalid API response", &request_id))?,
        request_id,
    })
}
