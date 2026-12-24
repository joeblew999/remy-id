// Sign people in to a web app with Remy ID: go-oidc and golang.org/x/oauth2, on net/http.
//
// The app keeps its sessions in memory, so they end when it restarts. Use a real session store
// (a database, Redis) for anything beyond trying it out.
package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

const cookieName = "session"

// person is who signed in, as /me shows it.
type person struct {
	Sub   string  `json:"sub"`
	Email *string `json:"email"`
	Name  *string `json:"name"`
}

// session is a sign-in in progress, then the signed-in person and their tokens.
type session struct {
	state, nonce, verifier string
	person                 *person
	refreshToken, idToken  string
}

type app struct {
	issuer        string
	clientID      string
	clientSecret  string
	appURL        *url.URL
	sessionSecret []byte
	oauth         oauth2.Config
	verifier      *oidc.IDTokenVerifier
	provider      *oidc.Provider
	endpoints     struct {
		Revocation string `json:"revocation_endpoint"`
		EndSession string `json:"end_session_endpoint"`
	}

	mu       sync.Mutex
	sessions map[string]*session
}

func required(name string) string {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		log.Fatalf("Set %s before starting the app (see README.md).", name)
	}
	return value
}

func randomString() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// sign gives the cookie value for a session id: the id and its HMAC with SESSION_SECRET.
func (a *app) sign(id string) string {
	mac := hmac.New(sha256.New, a.sessionSecret)
	mac.Write([]byte(id))
	return id + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (a *app) sessionOf(r *http.Request) (string, *session) {
	cookie, err := r.Cookie(cookieName)
	if err != nil {
		return "", nil
	}
	id, _, ok := strings.Cut(cookie.Value, ".")
	if !ok || !hmac.Equal([]byte(a.sign(id)), []byte(cookie.Value)) {
		return "", nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return id, a.sessions[id]
}

func (a *app) startSession(w http.ResponseWriter, s *session) {
	id := randomString()
	a.mu.Lock()
	a.sessions[id] = s
	a.mu.Unlock()
	http.SetCookie(w, &http.Cookie{
		Name:     cookieName,
		Value:    a.sign(id),
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   a.appURL.Scheme == "https",
		MaxAge:   24 * 60 * 60,
	})
}

func (a *app) endSession(w http.ResponseWriter, r *http.Request) {
	if id, _ := a.sessionOf(r); id != "" {
		a.mu.Lock()
		delete(a.sessions, id)
		a.mu.Unlock()
	}
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: "", Path: "/", MaxAge: -1})
}

func (a *app) home(w http.ResponseWriter, r *http.Request) {
	body := `<p>You are not signed in.</p><p><a href="/login">Sign in with Remy ID</a></p>`
	if _, s := a.sessionOf(r); s != nil && s.person != nil {
		who := s.person.Sub
		if s.person.Email != nil {
			who = *s.person.Email
		}
		body = fmt.Sprintf(`<p>Signed in as %s.</p><p><a href="/logout">Sign out</a></p>`, html.EscapeString(who))
	}
	w.Header().Set("content-type", "text/html; charset=utf-8")
	fmt.Fprintf(w, "<!doctype html><title>Remy ID example</title>%s", body)
}

func (a *app) me(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("content-type", "application/json")
	_, s := a.sessionOf(r)
	if s == nil || s.person == nil {
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "Not signed in"})
		return
	}
	_ = json.NewEncoder(w).Encode(s.person)
}

// login sends the person to Remy ID, with PKCE (S256), a state and a nonce kept in their session.
func (a *app) login(w http.ResponseWriter, r *http.Request) {
	s := &session{state: randomString(), nonce: randomString(), verifier: oauth2.GenerateVerifier()}
	a.startSession(w, s)
	target := a.oauth.AuthCodeURL(s.state, oidc.Nonce(s.nonce), oauth2.S256ChallengeOption(s.verifier))
	http.Redirect(w, r, target, http.StatusFound)
}

func (a *app) failed(w http.ResponseWriter, reason error) {
	log.Printf("Sign-in failed: %v", reason)
	http.Error(w, "We couldn't complete the sign-in. Please try again.", http.StatusBadRequest)
}

// callback is where Remy ID sends the person back: check the state and the issuer, exchange the
// code with the verifier, check the ID token and its nonce, then read userinfo.
func (a *app) callback(w http.ResponseWriter, r *http.Request) {
	_, s := a.sessionOf(r)
	if s == nil || s.state == "" {
		http.Error(w, "This sign-in has expired. Please start again.", http.StatusBadRequest)
		return
	}
	query := r.URL.Query()
	if query.Get("state") != s.state {
		a.failed(w, fmt.Errorf("the state does not match"))
		return
	}
	// RFC 9207: Remy ID names itself on the redirect.
	if iss := query.Get("iss"); iss != "" && iss != a.issuer {
		a.failed(w, fmt.Errorf("unexpected iss %q", iss))
		return
	}
	if e := query.Get("error"); e != "" {
		a.failed(w, fmt.Errorf("%s: %s", e, query.Get("error_description")))
		return
	}
	ctx := r.Context()
	tokens, err := a.oauth.Exchange(ctx, query.Get("code"), oauth2.VerifierOption(s.verifier))
	if err != nil {
		a.failed(w, err)
		return
	}
	rawIDToken, _ := tokens.Extra("id_token").(string)
	idToken, err := a.verifier.Verify(ctx, rawIDToken)
	if err != nil {
		a.failed(w, err)
		return
	}
	if idToken.Nonce != s.nonce {
		a.failed(w, fmt.Errorf("the nonce does not match"))
		return
	}
	// The email address and name come from userinfo, not from the ID token.
	info, err := a.provider.UserInfo(ctx, oauth2.StaticTokenSource(tokens))
	if err != nil || info.Subject != idToken.Subject {
		a.failed(w, fmt.Errorf("userinfo: %v", err))
		return
	}
	var profile struct {
		Name string `json:"name"`
	}
	if err := info.Claims(&profile); err != nil {
		a.failed(w, err)
		return
	}
	p := &person{Sub: idToken.Subject}
	if info.EmailVerified {
		p.Email = &info.Email
	}
	if profile.Name != "" {
		p.Name = &profile.Name
	}
	a.endSession(w, r)
	a.startSession(w, &session{person: p, refreshToken: tokens.RefreshToken, idToken: rawIDToken})
	http.Redirect(w, r, "/", http.StatusFound)
}

// revoke revokes a refresh token at Remy ID, authenticating with HTTP Basic.
func (a *app) revoke(ctx context.Context, refreshToken string) error {
	form := url.Values{"token": {refreshToken}, "token_type_hint": {"refresh_token"}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.endpoints.Revocation, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("content-type", "application/x-www-form-urlencoded")
	req.SetBasicAuth(url.QueryEscape(a.clientID), url.QueryEscape(a.clientSecret))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("revocation answered %s", res.Status)
	}
	return nil
}

// logout revokes the refresh token, forgets the session, then ends the Remy ID session too
// (optional) and comes back to the app's address.
func (a *app) logout(w http.ResponseWriter, r *http.Request) {
	_, s := a.sessionOf(r)
	a.endSession(w, r)
	if s == nil || s.person == nil {
		http.Redirect(w, r, "/", http.StatusFound)
		return
	}
	if s.refreshToken != "" {
		if err := a.revoke(r.Context(), s.refreshToken); err != nil {
			log.Printf("Revoking the refresh token failed: %v", err)
		}
	}
	params := url.Values{"post_logout_redirect_uri": {a.appURL.JoinPath("/").String()}}
	if s.idToken != "" {
		params.Set("id_token_hint", s.idToken)
	}
	http.Redirect(w, r, a.endpoints.EndSession+"?"+params.Encode(), http.StatusFound)
}

func main() {
	appURL, err := url.Parse(strings.TrimSpace(os.Getenv("APP_URL")))
	if err != nil || appURL.Host == "" {
		appURL, _ = url.Parse("http://localhost:3000")
	}
	a := &app{
		// The issuer is the Remy ID's address followed by /api/auth, exactly.
		issuer:        strings.TrimSuffix(required("REMY_ID_ISSUER"), "/"),
		clientID:      required("REMY_ID_CLIENT_ID"),
		clientSecret:  required("REMY_ID_CLIENT_SECRET"),
		sessionSecret: []byte(required("SESSION_SECRET")),
		appURL:        appURL,
		sessions:      map[string]*session{},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	// Discovery, which also checks that the issuer is exactly the one given.
	a.provider, err = oidc.NewProvider(ctx, a.issuer)
	if err != nil {
		log.Fatalf("Remy ID discovery failed: %v", err)
	}
	if err := a.provider.Claims(&a.endpoints); err != nil {
		log.Fatalf("Remy ID discovery failed: %v", err)
	}
	endpoint := a.provider.Endpoint()
	// Remy ID accepts the client secret only as HTTP Basic (client_secret_basic).
	endpoint.AuthStyle = oauth2.AuthStyleInHeader
	a.oauth = oauth2.Config{
		ClientID:     a.clientID,
		ClientSecret: a.clientSecret,
		Endpoint:     endpoint,
		RedirectURL:  appURL.JoinPath("/callback").String(),
		Scopes:       []string{oidc.ScopeOpenID, "profile", "email", oidc.ScopeOfflineAccess},
	}
	// go-oidc takes the signing algorithms from discovery: EdDSA for Remy ID.
	a.verifier = a.provider.Verifier(&oidc.Config{ClientID: a.clientID})

	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", a.home)
	mux.HandleFunc("GET /me", a.me)
	mux.HandleFunc("GET /login", a.login)
	mux.HandleFunc("GET /callback", a.callback)
	mux.HandleFunc("GET /logout", a.logout)

	// PORT when the app runs behind a proxy; otherwise the port in APP_URL.
	port := os.Getenv("PORT")
	if port == "" {
		port = appURL.Port()
	}
	if port == "" {
		port = "3000"
	}
	log.Printf("Listening on port %s, at %s", port, appURL.String())
	server := &http.Server{Addr: ":" + port, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	log.Fatal(server.ListenAndServe())
}
