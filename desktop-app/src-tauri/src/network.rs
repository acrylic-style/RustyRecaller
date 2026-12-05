use std::time::Duration;

use reqwest::{header, redirect::Policy, Client, Method, Url};
use serde::{Deserialize, Serialize};
use tauri::State;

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
    method: String,
    authorization: Option<String>,
    body: Option<String>,
}

#[derive(Serialize)]
pub struct ApiResponse {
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
    let mut outgoing = client.request(method, url);
    if let Some(authorization) = request.authorization {
        outgoing = outgoing.header(header::AUTHORIZATION, authorization);
    }
    if let Some(body) = request.body {
        outgoing = outgoing
            .header(header::CONTENT_TYPE, "application/json")
            .body(body);
    }
    let mut response = outgoing
        .send()
        .await
        .map_err(|_| "API connection failed.")?;
    let status = response.status();
    if status.is_redirection() {
        return Err("The API redirected the request.".into());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "API response interrupted.")?
    {
        if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err("API response exceeded the download limit.".into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(ApiResponse {
        status: status.as_u16(),
        body: String::from_utf8(body).map_err(|_| "Invalid API response.")?,
    })
}
