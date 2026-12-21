use std::time::Duration;

use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use url::Url;

use crate::connection::Credentials;

pub const MAX_UPLOAD_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_DOWNLOAD_BYTES: u64 = 64 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Debug, Error)]
pub enum AttachmentError {
    #[error("the attachment name is empty")]
    EmptyName,
    #[error("that is not a valid attachment reference")]
    InvalidRef,
    #[error("the file is empty")]
    Empty,
    #[error("the file is larger than the {} MB the app will send", MAX_UPLOAD_BYTES / (1024 * 1024))]
    TooLarge,
    #[error("the server address is not usable for downloads")]
    BadServer,
    #[error("could not reach the server: {0}")]
    Network(String),
    #[error("the server sent an unexpected reply")]
    Malformed,
    #[error("{message}")]
    Server {
        status: u16,
        code: String,
        message: String,
    },
}

impl AttachmentError {
    pub fn code(&self) -> String {
        match self {
            Self::EmptyName | Self::InvalidRef | Self::Empty => "invalid_attachment".into(),
            Self::TooLarge => "ATTACHMENT_TOO_LARGE".into(),
            Self::BadServer => "invalid_url".into(),
            Self::Network(_) => "network".into(),
            Self::Malformed => "malformed_reply".into(),
            Self::Server { code, .. } => code.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Uploaded {
    #[serde(rename = "ref")]
    pub reference: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
}

#[derive(Debug, Deserialize)]
struct ErrorEnvelope {
    error: ErrorBody,
}

#[derive(Debug, Deserialize)]
struct ErrorBody {
    code: Option<String>,
    message: Option<String>,
}

pub fn http_base(credentials: &Credentials) -> Result<Url, AttachmentError> {
    let mut url = Url::parse(credentials.url()).map_err(|_| AttachmentError::BadServer)?;
    let scheme = match url.scheme() {
        "ws" => "http",
        "wss" => "https",
        _ => return Err(AttachmentError::BadServer),
    };
    url.set_scheme(scheme)
        .map_err(|_| AttachmentError::BadServer)?;
    url.set_path("/api/attachments");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

pub fn valid_ref(reference: &str) -> bool {
    !reference.is_empty()
        && reference.len() <= 128
        && reference
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn encode_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub fn build_client() -> Client {
    Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(TRANSFER_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_default()
}

async fn server_error(response: reqwest::Response) -> AttachmentError {
    let status = response.status();
    let envelope = response.json::<ErrorEnvelope>().await.ok();
    let (code, message) = match envelope {
        Some(ErrorEnvelope { error }) => (
            error.code.unwrap_or_else(|| fallback_code(status)),
            error
                .message
                .unwrap_or_else(|| format!("the server answered {status}")),
        ),
        None => (
            fallback_code(status),
            format!("the server answered {status}"),
        ),
    };
    AttachmentError::Server {
        status: status.as_u16(),
        code,
        message,
    }
}

fn fallback_code(status: StatusCode) -> String {
    match status {
        StatusCode::UNAUTHORIZED => "MISSING_KEY",
        StatusCode::FORBIDDEN => "INVALID_KEY",
        StatusCode::PAYLOAD_TOO_LARGE => "ATTACHMENT_TOO_LARGE",
        StatusCode::UNSUPPORTED_MEDIA_TYPE => "ATTACHMENT_UNSUPPORTED",
        StatusCode::NOT_FOUND => "ATTACHMENT_NOT_FOUND",
        StatusCode::TOO_MANY_REQUESTS => "TOO_MANY_ATTEMPTS",
        _ => "HTTP_ERROR",
    }
    .to_string()
}

pub async fn upload(
    client: &Client,
    credentials: &Credentials,
    name: &str,
    mime: &str,
    body: Vec<u8>,
) -> Result<Uploaded, AttachmentError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AttachmentError::EmptyName);
    }
    if body.is_empty() {
        return Err(AttachmentError::Empty);
    }
    if body.len() > MAX_UPLOAD_BYTES {
        return Err(AttachmentError::TooLarge);
    }
    let mime = if mime.trim().is_empty() {
        "application/octet-stream"
    } else {
        mime.trim()
    };
    let response = client
        .post(http_base(credentials)?)
        .header(AUTHORIZATION, format!("Bearer {}", credentials.key()))
        .header(CONTENT_TYPE, mime)
        .header("X-File-Name", encode_name(name))
        .body(body)
        .send()
        .await
        .map_err(|e| AttachmentError::Network(e.without_url().to_string()))?;
    if response.status() != StatusCode::CREATED && !response.status().is_success() {
        return Err(server_error(response).await);
    }
    response
        .json::<Uploaded>()
        .await
        .map_err(|_| AttachmentError::Malformed)
}

pub async fn download(
    client: &Client,
    credentials: &Credentials,
    reference: &str,
) -> Result<Vec<u8>, AttachmentError> {
    if !valid_ref(reference) {
        return Err(AttachmentError::InvalidRef);
    }
    let mut url = http_base(credentials)?;
    url.path_segments_mut()
        .map_err(|_| AttachmentError::BadServer)?
        .push(reference);
    let mut response = client
        .get(url)
        .header(AUTHORIZATION, format!("Bearer {}", credentials.key()))
        .send()
        .await
        .map_err(|e| AttachmentError::Network(e.without_url().to_string()))?;
    if !response.status().is_success() {
        return Err(server_error(response).await);
    }
    if response
        .content_length()
        .is_some_and(|length| length > MAX_DOWNLOAD_BYTES)
    {
        return Err(AttachmentError::TooLarge);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| AttachmentError::Network(e.without_url().to_string()))?
    {
        if (bytes.len() + chunk.len()) as u64 > MAX_DOWNLOAD_BYTES {
            return Err(AttachmentError::TooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn credentials(url: &str) -> Credentials {
        Credentials::new(url, "jvs_secret").unwrap()
    }

    #[test]
    fn maps_the_socket_address_to_the_http_endpoint() {
        let plain = http_base(&credentials("nas:3000")).unwrap();
        assert_eq!(plain.as_str(), "http://nas:3000/api/attachments");
        let secure = http_base(&credentials("https://jarvis.example/ws")).unwrap();
        assert_eq!(secure.as_str(), "https://jarvis.example/api/attachments");
    }

    #[test]
    fn only_plain_references_are_accepted() {
        assert!(valid_ref("0b0c5a2e-6a52-4a39-9d0e-0d6a5f3a9a11"));
        assert!(!valid_ref(""));
        assert!(!valid_ref("../etc/passwd"));
        assert!(!valid_ref("a/b"));
        assert!(!valid_ref("a?b=c"));
        assert!(!valid_ref(&"a".repeat(129)));
    }

    #[test]
    fn encodes_file_names_for_the_header() {
        assert_eq!(encode_name("report v2.png"), "report%20v2.png");
        assert_eq!(encode_name("año.txt"), "a%C3%B1o.txt");
        assert_eq!(encode_name("a\r\nb"), "a%0D%0Ab");
    }

    #[test]
    fn server_codes_are_kept() {
        let error = AttachmentError::Server {
            status: 413,
            code: "ATTACHMENT_TOO_LARGE".into(),
            message: "too big".into(),
        };
        assert_eq!(error.code(), "ATTACHMENT_TOO_LARGE");
        assert_eq!(AttachmentError::Empty.code(), "invalid_attachment");
        assert_eq!(
            fallback_code(StatusCode::UNSUPPORTED_MEDIA_TYPE),
            "ATTACHMENT_UNSUPPORTED"
        );
    }
}
