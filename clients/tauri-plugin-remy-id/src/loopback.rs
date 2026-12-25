//! The loopback redirect (RFC 8252 §7.3): a listener on `127.0.0.1` and a port the OS picks, for
//! one sign-in. Remy ID matches loopback redirects on everything but the port, so the client
//! registers `http://127.0.0.1/callback` once and every sign-in uses a fresh port.

use std::sync::Arc;
use std::time::Duration;

use remy_id_client::{Error, Url};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

/// How long one connection may take to send its request line (browsers open idle preconnects).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_HEAD: usize = 16 * 1024;

pub(crate) struct Loopback {
    listener: TcpListener,
    /// Optional IPv6 loopback listener on the same port when registered as `localhost`.
    ipv6_listener: Option<TcpListener>,
    redirect: Url,
}

impl Loopback {
    /// Listens on the registered loopback host with a fresh port.
    pub(crate) async fn bind(registered: &Url) -> Result<Self, Error> {
        let addr = match registered.host() {
            Some(url::Host::Ipv6(_)) => "[::1]:0",
            _ => "127.0.0.1:0",
        };
        let listener = TcpListener::bind(addr)
            .await
            .map_err(|e| Error::Config(format!("loopback listener on {addr}: {e}")))?;
        let port = listener
            .local_addr()
            .map_err(|e| Error::Config(format!("loopback listener: {e}")))?
            .port();
        let ipv6_listener = match registered.host() {
            Some(url::Host::Domain(h)) if h.eq_ignore_ascii_case("localhost") => {
                TcpListener::bind(format!("[::1]:{port}")).await.ok()
            }
            _ => None,
        };
        let mut redirect = registered.clone();
        redirect
            .set_port(Some(port))
            .map_err(|()| Error::Config("loopback redirect cannot take a port".into()))?;
        Ok(Self {
            listener,
            ipv6_listener,
            redirect,
        })
    }

    /// The redirect URI for this sign-in, with its port.
    pub(crate) fn redirect_uri(&self) -> String {
        self.redirect.to_string()
    }

    /// Serves until a `GET` for the redirect path with `expected_state` arrives and returns its
    /// URL (with the query). The browser gets `page`; wrong state gets a 400 and keeps waiting;
    /// any other path gets a 404.
    pub(crate) async fn accept(self, page: String, expected_state: String) -> Result<Url, Error> {
        let (tx, mut rx) = mpsc::channel::<Url>(1);
        let page: Arc<str> = page.into();
        let expected_state: Arc<str> = expected_state.into();
        loop {
            tokio::select! {
                Some(url) = rx.recv() => return Ok(url),
                accepted = self.listener.accept() => {
                    let (stream, _) = accepted
                        .map_err(|e| Error::Config(format!("loopback listener: {e}")))?;
                    tokio::spawn(serve(
                        stream,
                        self.redirect.clone(),
                        page.clone(),
                        expected_state.clone(),
                        tx.clone(),
                    ));
                }
                accepted = accept_opt(self.ipv6_listener.as_ref()) => {
                    let (stream, _) = accepted
                        .map_err(|e| Error::Config(format!("loopback listener: {e}")))?;
                    tokio::spawn(serve(
                        stream,
                        self.redirect.clone(),
                        page.clone(),
                        expected_state.clone(),
                        tx.clone(),
                    ));
                }
            }
        }
    }
}

async fn accept_opt(
    listener: Option<&TcpListener>,
) -> std::io::Result<(TcpStream, std::net::SocketAddr)> {
    match listener {
        Some(l) => l.accept().await,
        None => std::future::pending().await,
    }
}

async fn serve(
    mut stream: TcpStream,
    redirect: Url,
    page: Arc<str>,
    expected_state: Arc<str>,
    tx: mpsc::Sender<Url>,
) {
    let Ok(Ok(head)) = tokio::time::timeout(REQUEST_TIMEOUT, read_head(&mut stream)).await else {
        return;
    };
    match callback_url(&head, &redirect) {
        Some(url) => {
            let mut states = url
                .query_pairs()
                .filter_map(|(k, v)| (k == "state").then_some(v));
            let matched = states.next().as_deref() == Some(expected_state.as_ref())
                && states.next().is_none();
            if !matched {
                let _ = respond(&mut stream, "400 Bad Request", "Invalid sign-in state").await;
                return;
            }
            let _ = respond(&mut stream, "200 OK", &page).await;
            let _ = tx.send(url).await;
        }
        None => {
            let _ = respond(&mut stream, "404 Not Found", "Not found").await;
        }
    }
}

async fn read_head(stream: &mut TcpStream) -> std::io::Result<String> {
    let mut head = Vec::with_capacity(1024);
    let mut buf = [0u8; 1024];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") && head.len() < MAX_HEAD {
        let n = stream.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        head.extend_from_slice(&buf[..n]);
    }
    Ok(String::from_utf8_lossy(&head).into_owned())
}

/// `GET <path>?<query> HTTP/1.x` for the redirect path → the full callback URL.
pub(crate) fn callback_url(head: &str, redirect: &Url) -> Option<Url> {
    let mut parts = head.lines().next()?.split_whitespace();
    let (method, target) = (parts.next()?, parts.next()?);
    if method != "GET" || !target.starts_with('/') || target.starts_with("//") {
        return None;
    }
    let url = redirect.join(target).ok()?;
    (url.path() == redirect.path()).then_some(url)
}

async fn respond(stream: &mut TcpStream, status: &str, body: &str) -> std::io::Result<()> {
    let response = format!(
        "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\ncache-control: no-store\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await?;
    stream.shutdown().await
}

/// What the browser tab shows once Remy ID has sent it back to the app.
pub(crate) fn done_page(app_name: &str) -> String {
    let name = html_escape(app_name);
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{name}</title>\
         <meta name=\"viewport\" content=\"width=device-width\">\
         <style>body{{font:16px system-ui,sans-serif;margin:20vh auto;max-width:28rem;text-align:center;color:#222}}</style>\
         </head><body><h1>Back to {name}</h1><p>You can close this tab.</p></body></html>"
    )
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_redirect_path_is_a_callback() {
        let redirect = Url::parse("http://127.0.0.1:50000/callback").unwrap();
        let head = "GET /callback?code=abc&state=xyz&iss=http%3A%2F%2Flocalhost HTTP/1.1\r\nHost: x\r\n\r\n";
        let url = callback_url(head, &redirect).unwrap();
        assert_eq!(url.path(), "/callback");
        assert_eq!(url.port(), Some(50000));
        assert!(url.query_pairs().any(|(k, v)| k == "code" && v == "abc"));
        assert!(callback_url("GET /favicon.ico HTTP/1.1\r\n\r\n", &redirect).is_none());
        assert!(callback_url("POST /callback HTTP/1.1\r\n\r\n", &redirect).is_none());
        assert!(callback_url("GET http://evil/callback HTTP/1.1\r\n\r\n", &redirect).is_none());
        assert!(callback_url("GET //evil/callback HTTP/1.1\r\n\r\n", &redirect).is_none());
        assert!(callback_url("", &redirect).is_none());
    }

    #[test]
    fn the_done_page_escapes_the_app_name() {
        assert!(done_page("<b>").contains("&lt;b&gt;"));
    }

    #[tokio::test]
    async fn serves_one_callback_and_ignores_other_requests() {
        let registered = Url::parse("http://127.0.0.1/callback").unwrap();
        let loopback = Loopback::bind(&registered).await.unwrap();
        let redirect = Url::parse(&loopback.redirect_uri()).unwrap();
        assert_ne!(redirect.port(), None);
        let port = redirect.port().unwrap();
        let waiter = tokio::spawn(loopback.accept(done_page("Example"), "s".into()));

        // an idle preconnect, a stray path, a wrong-state callback, then the real callback
        let _idle = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let stray = get(port, "/favicon.ico").await;
        assert!(stray.starts_with("HTTP/1.1 404"));
        let wrong_state = get(port, "/callback?code=c&state=other").await;
        assert!(wrong_state.starts_with("HTTP/1.1 400"));
        let ok = get(port, "/callback?code=c&state=s").await;
        assert!(ok.starts_with("HTTP/1.1 200"));
        assert!(ok.contains("Back to Example"));

        let url = waiter.await.unwrap().unwrap();
        assert_eq!(url.query(), Some("code=c&state=s"));
    }

    async fn get(port: u16, target: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        out
    }
}
