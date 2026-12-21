use std::sync::{Arc, Mutex};

use jarvis_desktop_lib::{build_client, download, upload, AttachmentError, Credentials};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Debug, Clone, Default)]
struct Captured {
    request_line: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Captured {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

async fn serve_once(reply: Vec<u8>) -> (u16, Arc<Mutex<Captured>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let captured = Arc::new(Mutex::new(Captured::default()));
    let sink = captured.clone();
    tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 4096];
        let head_end = loop {
            let read = stream.read(&mut chunk).await.unwrap();
            assert!(read > 0);
            buffer.extend_from_slice(&chunk[..read]);
            if let Some(position) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                break position + 4;
            }
        };
        let head = String::from_utf8_lossy(&buffer[..head_end]).to_string();
        let mut lines = head.split("\r\n");
        let request_line = lines.next().unwrap().to_string();
        let headers: Vec<(String, String)> = lines
            .filter_map(|line| line.split_once(':'))
            .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
            .collect();
        let length: usize = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
            .and_then(|(_, v)| v.parse().ok())
            .unwrap_or(0);
        while buffer.len() < head_end + length {
            let read = stream.read(&mut chunk).await.unwrap();
            if read == 0 {
                break;
            }
            buffer.extend_from_slice(&chunk[..read]);
        }
        *sink.lock().unwrap() = Captured {
            request_line,
            headers,
            body: buffer[head_end..].to_vec(),
        };
        stream.write_all(&reply).await.unwrap();
        let _ = stream.shutdown().await;
    });
    (port, captured)
}

fn http(status: &str, content_type: &str, body: &[u8]) -> Vec<u8> {
    let mut out = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    )
    .into_bytes();
    out.extend_from_slice(body);
    out
}

fn credentials(port: u16) -> Credentials {
    Credentials::new(&format!("127.0.0.1:{port}"), "jvs_secret_key").unwrap()
}

#[tokio::test]
async fn uploads_the_body_with_the_key_in_the_header() {
    let reply = http(
        "201 Created",
        "application/json",
        br#"{"ref":"abc-123","name":"my photo.png","mime":"image/png","size":4}"#,
    );
    let (port, captured) = serve_once(reply).await;
    let uploaded = upload(
        &build_client(),
        &credentials(port),
        "my photo.png",
        "image/png",
        vec![1, 2, 3, 4],
    )
    .await
    .unwrap();
    assert_eq!(uploaded.reference, "abc-123");
    assert_eq!(uploaded.size, 4);
    let seen = captured.lock().unwrap().clone();
    assert_eq!(seen.request_line, "POST /api/attachments HTTP/1.1");
    assert_eq!(seen.header("authorization"), Some("Bearer jvs_secret_key"));
    assert_eq!(seen.header("content-type"), Some("image/png"));
    assert_eq!(seen.header("x-file-name"), Some("my%20photo.png"));
    assert_eq!(seen.body, vec![1, 2, 3, 4]);
}

#[tokio::test]
async fn keeps_the_server_error_code() {
    let reply = http(
        "413 Payload Too Large",
        "application/json",
        br#"{"error":{"code":"ATTACHMENT_TOO_LARGE","message":"over the upload limit"}}"#,
    );
    let (port, _) = serve_once(reply).await;
    let error = upload(
        &build_client(),
        &credentials(port),
        "a.png",
        "image/png",
        vec![1],
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "ATTACHMENT_TOO_LARGE");
    assert_eq!(error.to_string(), "over the upload limit");
}

#[tokio::test]
async fn falls_back_to_a_code_from_the_status() {
    let reply = http("403 Forbidden", "text/plain", b"nope");
    let (port, _) = serve_once(reply).await;
    let error = upload(
        &build_client(),
        &credentials(port),
        "a.png",
        "image/png",
        vec![1],
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "INVALID_KEY");
}

#[tokio::test]
async fn refuses_bad_input_before_touching_the_network() {
    let credentials = credentials(1);
    let client = build_client();
    assert!(matches!(
        upload(&client, &credentials, " ", "image/png", vec![1]).await,
        Err(AttachmentError::EmptyName)
    ));
    assert!(matches!(
        upload(&client, &credentials, "a.png", "image/png", vec![]).await,
        Err(AttachmentError::Empty)
    ));
    assert!(matches!(
        download(&client, &credentials, "../secret").await,
        Err(AttachmentError::InvalidRef)
    ));
}

#[tokio::test]
async fn downloads_the_bytes_with_the_key_in_the_header() {
    let reply = http("200 OK", "image/png", &[9, 8, 7]);
    let (port, captured) = serve_once(reply).await;
    let bytes = download(&build_client(), &credentials(port), "abc-123")
        .await
        .unwrap();
    assert_eq!(bytes, vec![9, 8, 7]);
    let seen = captured.lock().unwrap().clone();
    assert_eq!(seen.request_line, "GET /api/attachments/abc-123 HTTP/1.1");
    assert_eq!(seen.header("authorization"), Some("Bearer jvs_secret_key"));
}

#[tokio::test]
async fn reports_a_missing_attachment() {
    let reply = http(
        "404 Not Found",
        "application/json",
        br#"{"error":{"code":"ATTACHMENT_NOT_FOUND","message":"unknown attachment"}}"#,
    );
    let (port, _) = serve_once(reply).await;
    let error = download(&build_client(), &credentials(port), "gone")
        .await
        .unwrap_err();
    assert_eq!(error.code(), "ATTACHMENT_NOT_FOUND");
}

#[tokio::test]
async fn error_text_never_contains_the_key() {
    let (port, _) = serve_once(Vec::new()).await;
    let error = download(&build_client(), &credentials(port), "abc")
        .await
        .unwrap_err();
    assert!(!error.to_string().contains("jvs_secret_key"));
    assert!(!format!("{error:?}").contains("jvs_secret_key"));
}
