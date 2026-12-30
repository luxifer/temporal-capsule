package capsule

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"testing"
)

func xRobotsOK(t *testing.T, resp *http.Response) {
	t.Helper()
	if got := resp.Header.Get("X-Robots-Tag"); got != "noindex, nofollow, noarchive" {
		t.Errorf("X-Robots-Tag = %q, want %q", got, "noindex, nofollow, noarchive")
	}
	if got := resp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
	}
}

// TestHealthRobotsRootAndPocketBaseRoutes verifies the neutral public routes
// and the complete absence of leakage from default PocketBase routes.
func TestHealthRobotsRootAndPocketBaseRoutes(t *testing.T) {
	e := newTestEnv(t, nil)
	c := e.client()

	// /healthz
	resp, data := e.do(c, http.MethodGet, "/healthz", nil, "", nil)
	if resp.StatusCode != 200 || strings.TrimSpace(string(data)) != `{"status":"ok"}` {
		t.Errorf("/healthz: %d %s", resp.StatusCode, data)
	}
	xRobotsOK(t, resp)

	// /robots.txt
	resp, data = e.do(c, http.MethodGet, "/robots.txt", nil, "", nil)
	if resp.StatusCode != 200 || string(data) != "User-agent: *\nDisallow: /\n" {
		t.Errorf("/robots.txt: %d %q", resp.StatusCode, data)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/plain") {
		t.Errorf("/robots.txt Content-Type = %q", ct)
	}
	xRobotsOK(t, resp)

	// / → neutral 404, no listing and no internal mention.
	resp, data = e.do(c, http.MethodGet, "/", nil, "", nil)
	if resp.StatusCode != 404 || string(data) != "Not found\n" {
		t.Errorf("/: %d %q", resp.StatusCode, data)
	}
	xRobotsOK(t, resp)
	if strings.Contains(strings.ToLower(string(data)), "pocketbase") {
		t.Errorf("/ PocketBase leak: %s", data)
	}

	// Default PocketBase routes: never mounted, never any data.
	pbRoutes := []struct{ method, path string }{
		{"GET", "/api/collections"},
		{"GET", "/api/collections/users/records"},
		{"POST", "/api/collections/users/records"},
		{"GET", "/api/collections/profiles/records"},
		{"GET", "/api/admins"},
		{"POST", "/api/admins/auth-with-password"},
		{"GET", "/api/settings"},
		{"GET", "/api/health"},
		{"GET", "/api/files/test/1/a.png"},
		{"GET", "/api/backups"},
		{"GET", "/api/realtime"},
		{"GET", "/_/"},
		{"GET", "/_/api/collections"},
		{"GET", "/_/api/settings"},
		{http.MethodDelete, "/api/collections/users"},
	}
	for _, rt := range pbRoutes {
		var body io.Reader
		if rt.method == "POST" {
			body = strings.NewReader(`{}`)
		}
		resp, data := e.do(c, rt.method, rt.path, body, "application/json", nil)
		if resp.StatusCode != 404 {
			t.Errorf("%s %s: status %d (want 404), body %s", rt.method, rt.path, resp.StatusCode, data)
		}
		xRobotsOK(t, resp)
		low := strings.ToLower(string(data))
		for _, forbidden := range []string{"pocketbase", "collection", "records", "tokenKey", "users"} {
			if strings.Contains(low, strings.ToLower(forbidden)) {
				t.Errorf("%s %s: suspicious body %q", rt.method, rt.path, data)
			}
		}
		if strings.HasPrefix(rt.path, "/api/") && !strings.HasPrefix(rt.path, "/api/capsule/") {
			var eb map[string]string
			if err := json.Unmarshal(data, &eb); err != nil || eb["error"] == "" || eb["message"] == "" {
				t.Errorf("%s %s: API 404 is not JSON: %s", rt.method, rt.path, data)
			}
		}
	}
}

// TestFirstBootCreatesCapsuleAndLogs verifies automatic creation, the token and the logs.
func TestFirstBootCreatesCapsuleAndLogs(t *testing.T) {
	e := newTestEnv(t, nil)
	tok := e.token()
	if len(tok) < 43 {
		t.Errorf("capsule token too short: %d characters", len(tok))
	}
	re := regexp.MustCompile(`^[A-Za-z0-9_-]{43,}$`)
	if !re.MatchString(tok) {
		t.Errorf("capsule token is not base64url: %q", tok)
	}
	wantLog := "Capsule ready: http://capsule.example.test/c/" + tok + "/"
	if !e.logs.Contains(wantLog) {
		t.Errorf("missing startup log: %q\nlogs:\n%s", wantLog, e.logs.String())
	}

	// Exact line (without prefix) is present.
	found := false
	for _, l := range e.logs.Lines() {
		if l == wantLog {
			found = true
		}
	}
	if !found {
		t.Errorf("exact line %q is missing from the logs", wantLog)
	}

	c := e.client()
	st := e.state(c)
	if !sameKeySet(st, "sealed", "profileCount", "canRegister", "openAt") {
		t.Errorf("unauthenticated state: unexpected fields %v", st)
	}
	if st["sealed"] != false || st["profileCount"] != float64(0) || st["canRegister"] != true || st["openAt"] != "2027-12-25T18:00:00Z" {
		t.Errorf("unexpected initial state: %v", st)
	}

	var n int
	if err := e.app.db().NewQuery(`SELECT COUNT(*) FROM capsule_settings`).Row(&n); err != nil || n != 1 {
		t.Errorf("capsule_settings: %d row(s), err=%v", n, err)
	}
}

// TestTokenPersistsAcrossRestarts: same DB, two boots, same URL and same data/sessions.
func TestTokenPersistsAcrossRestarts(t *testing.T) {
	e := newTestEnv(t, nil)
	tok1 := e.token()
	alice := e.client()
	reg := e.register(alice, "Alice", "Europe/Paris")

	resp, data := e.createText(alice, map[string]string{"text": "Persistent memory"})
	if resp.StatusCode != 201 {
		t.Fatalf("text creation: %d %s", resp.StatusCode, data)
	}
	entry := decodeEntry(t, data)

	if e.app.backups.Enabled() {
		t.Fatalf("backups enabled without BACKUP_PASSWORD")
	}

	// Restart on the same data directory.
	e.restart()
	tok2 := e.token()
	if tok1 != tok2 {
		t.Fatalf("token changed after restart: %q → %q", tok1, tok2)
	}
	wantLog := "Capsule ready: http://capsule.example.test/c/" + tok1 + "/"
	count := 0
	for _, l := range e.logs.Lines() {
		if l == wantLog {
			count++
		}
	}
	if count < 2 {
		t.Errorf("\"Capsule ready\" log expected at each startup (twice), seen %d times", count)
	}

	var n int
	if err := e.app.db().NewQuery(`SELECT COUNT(*) FROM capsule_settings`).Row(&n); err != nil || n != 1 {
		t.Errorf("capsule_settings after restart: %d row(s), err=%v", n, err)
	}

	// The session and data survive the restart.
	st := e.state(alice)
	prof, ok := st["profile"].(map[string]any)
	if !ok || prof["id"] != reg.Profile.ID || prof["name"] != "Alice" {
		t.Errorf("session lost after restart: %v", st)
	}
	tl := e.timeline(alice)
	if len(tl.Entries) != 1 || tl.Entries[0]["text"] != "Persistent memory" || tl.Entries[0]["id"] != entry.ID {
		t.Errorf("entries lost after restart: %v", tl.Entries)
	}
}

func setCookieAttrs(t *testing.T, resp *http.Response) map[string]string {
	t.Helper()
	cookies := resp.Cookies()
	for _, ck := range cookies {
		if ck.Name != cookieName {
			continue
		}
		// Reads the SameSite attribute back from the raw header.
		out := map[string]string{"value": ck.Value}
		if ck.HttpOnly {
			out["HttpOnly"] = "true"
		}
		if ck.Secure {
			out["Secure"] = "true"
		}
		out["Path"] = ck.Path
		out["MaxAge"] = fmt.Sprint(ck.MaxAge)
		for _, h := range resp.Header.Values("Set-Cookie") {
			if strings.HasPrefix(h, cookieName+"=") {
				for _, part := range strings.Split(h, ";") {
					p := strings.TrimSpace(part)
					switch {
					case p == "HttpOnly":
						out["HttpOnly"] = "true"
					case p == "Secure":
						out["Secure"] = "true"
					case p == "SameSite=Lax":
						out["SameSite"] = "Lax"
					case strings.HasPrefix(p, "SameSite="):
						out["SameSite"] = strings.TrimPrefix(p, "SameSite=")
					}
				}
			}
		}
		return out
	}
	t.Fatalf("cookie %s missing from the response (Set-Cookie: %v)", cookieName, resp.Header.Values("Set-Cookie"))
	return nil
}

func TestRegisterValidationAndCookie(t *testing.T) {
	e := newTestEnv(t, nil)
	c := e.client()

	badNames := []string{"", "   ", strings.Repeat("a", 41)}
	for _, name := range badNames {
		resp, data := e.doJSON(c, http.MethodPost, e.api("/register"), map[string]string{"name": name, "timezone": "UTC"}, nil)
		if resp.StatusCode != 422 || errCode(t, data) != "invalid_name" {
			t.Errorf("name %q: status %d (%s), want 422 invalid_name", name, resp.StatusCode, data)
		}
	}
	for _, tz := range []string{"Mars/Olympus", "Local", "../etc/passwd", "Europe/Paris; DROP TABLE"} {
		resp, data := e.doJSON(c, http.MethodPost, e.api("/register"), map[string]string{"name": "Alice", "timezone": tz}, nil)
		if resp.StatusCode != 422 || errCode(t, data) != "invalid_timezone" {
			t.Errorf("timezone %q: status %d (%s), want 422 invalid_timezone", tz, resp.StatusCode, data)
		}
	}

	// Security headers on an API error.
	resp, _ := e.doJSON(c, http.MethodPost, e.api("/register"), map[string]string{"name": ""}, nil)
	xRobotsOK(t, resp)

	// Valid registration: trimmed name, default UTC timezone, compliant cookie.
	resp, data := e.doJSON(c, http.MethodPost, e.api("/register"), map[string]string{"name": "  Alice  "}, nil)
	if resp.StatusCode != 201 {
		t.Fatalf("Alice registration: %d %s", resp.StatusCode, data)
	}
	ck := setCookieAttrs(t, resp)
	if ck["HttpOnly"] != "true" || ck["SameSite"] != "Lax" || ck["Path"] != "/" || ck["MaxAge"] != "31536000" {
		t.Errorf("incorrect cookie attributes: %v", ck)
	}
	if ck["Secure"] == "true" {
		t.Errorf("unexpected Secure cookie over HTTP without X-Forwarded-Proto: %v", ck)
	}
	if len(ck["value"]) < 43 {
		t.Errorf("session token too short: %d", len(ck["value"]))
	}
	var reg registerOut
	if err := json.Unmarshal(data, &reg); err != nil {
		t.Fatalf("registration JSON: %v", err)
	}
	if reg.Profile.Name != "Alice" || reg.Profile.Timezone != "UTC" || reg.Profile.ID == "" {
		t.Errorf("unexpected created profile: %+v", reg.Profile)
	}
	if !strings.HasPrefix(reg.RecoveryURL, "http://capsule.example.test/recover/") {
		t.Errorf("unexpected recoveryUrl: %q", reg.RecoveryURL)
	}
	recToken := strings.TrimPrefix(reg.RecoveryURL, "http://capsule.example.test/recover/")
	if len(recToken) < 43 {
		t.Errorf("recovery token too short: %q", recToken)
	}

	// The session cookie and recovery token are hashed in the database (never in clear text).
	var sessHash, recHash string
	if err := e.app.db().NewQuery(`SELECT token_hash FROM sessions WHERE profile_id = {:p}`).Bind(map[string]any{"p": reg.Profile.ID}).Row(&sessHash); err != nil {
		t.Fatalf("reading session: %v", err)
	}
	if sessHash == ck["value"] || sessHash != hashToken(ck["value"]) || len(sessHash) != 64 {
		t.Errorf("session not hashed correctly: %q", sessHash)
	}
	if err := e.app.db().NewQuery(`SELECT token_hash FROM recovery_tokens WHERE profile_id = {:p}`).Bind(map[string]any{"p": reg.Profile.ID}).Row(&recHash); err != nil {
		t.Fatalf("reading recovery: %v", err)
	}
	if recHash == recToken || recHash != hashToken(recToken) || len(recHash) != 64 {
		t.Errorf("recovery token not hashed correctly: %q", recHash)
	}

	// One profile per browser/session: same cookie → 409 already_registered.
	resp, data = e.doJSON(c, http.MethodPost, e.api("/register"), map[string]string{"name": "Alice bis", "timezone": "UTC"}, nil)
	if resp.StatusCode != 409 || errCode(t, data) != "already_registered" {
		t.Errorf("re-registration in the same browser: %d %s", resp.StatusCode, data)
	}

	// Authenticated state.
	st := e.state(c)
	prof := st["profile"].(map[string]any)
	if prof["name"] != "Alice" || prof["timezone"] != "UTC" || st["partner"] != nil {
		t.Errorf("unexpected authenticated state: %v", st)
	}
	if st["canRegister"] != false || st["sealed"] != false {
		t.Errorf("authenticated state: unexpected canRegister/sealed: %v", st)
	}
	ready, _ := st["ready"].(map[string]any)
	if ready == nil || ready["me"] != false || ready["partner"] != false || ready["both"] != false {
		t.Errorf("unexpected initial ready: %v", st["ready"])
	}
	if _, has := st["download"]; has {
		t.Errorf("download present before sealing: %v", st)
	}

	// Second profile from another browser, 40-character name after trim.
	c2 := e.client()
	longName := strings.Repeat("é", 40)
	resp, data = e.doJSON(c2, http.MethodPost, e.api("/register"), map[string]string{"name": "  " + longName + "  ", "timezone": "America/Mexico_City"}, nil)
	if resp.StatusCode != 201 {
		t.Fatalf("Bob registration: %d %s", resp.StatusCode, data)
	}
	var reg2 registerOut
	_ = json.Unmarshal(data, &reg2)
	if reg2.Profile.Name != longName || reg2.Profile.Timezone != "America/Mexico_City" {
		t.Errorf("unexpected profile 2: %+v", reg2.Profile)
	}

	// Capsule full: 3rd browser → 409 capsule_full.
	c3 := e.client()
	resp, data = e.doJSON(c3, http.MethodPost, e.api("/register"), map[string]string{"name": "Charlie", "timezone": "UTC"}, nil)
	if resp.StatusCode != 409 || errCode(t, data) != "capsule_full" {
		t.Errorf("3rd registration: %d %s", resp.StatusCode, data)
	}
	st = e.state(c3)
	if st["profileCount"] != float64(2) || st["canRegister"] != false {
		t.Errorf("unexpected full state: %v", st)
	}
	if _, has := st["profile"]; has {
		t.Errorf("unauthenticated state must not contain profile: %v", st)
	}

	// Status without a profile: the capsule is full but not sealed.
	if st["sealed"] != false {
		t.Errorf("unexpected sealed: %v", st)
	}
}

func TestRegisterConcurrentRaceNeverExceedsTwo(t *testing.T) {
	e := newTestEnv(t, nil)

	const n = 16
	var wg sync.WaitGroup
	start := make(chan struct{})
	results := make([]int, n)
	codes := make([]string, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			c := e.client()
			<-start
			resp, data := e.doJSON(c, http.MethodPost, e.api("/register"), map[string]string{"name": fmt.Sprintf("Profile %d", i), "timezone": "UTC"}, nil)
			results[i] = resp.StatusCode
			if resp.StatusCode != 201 {
				var eb struct {
					Error string `json:"error"`
				}
				_ = json.Unmarshal(data, &eb)
				codes[i] = eb.Error
			}
		}(i)
	}
	close(start)
	wg.Wait()

	created, full := 0, 0
	for i := 0; i < n; i++ {
		switch results[i] {
		case 201:
			created++
		case 409:
			if codes[i] != "capsule_full" {
				t.Errorf("goroutine %d: code %q instead of capsule_full", i, codes[i])
			}
			full++
		default:
			t.Errorf("goroutine %d: unexpected status %d (%s)", i, results[i], codes[i])
		}
	}
	if created != 2 || full != n-2 {
		t.Errorf("registration race: %d created, %d rejected (want 2 and %d)", created, full, n-2)
	}
	var count int
	if err := e.app.db().NewQuery(`SELECT COUNT(*) FROM profiles`).Row(&count); err != nil || count != 2 {
		t.Errorf("profiles in database: %d (err=%v), want 2", count, err)
	}
	// The SQLite trigger is the ultimate safeguard: a direct INSERT of the 3rd profile fails.
	_, err := e.app.db().NewQuery(`INSERT INTO profiles (id, name, timezone, ready, created_at) VALUES ('x', 'X', 'UTC', 0, 'now')`).Execute()
	if err == nil || !strings.Contains(err.Error(), "capsule_full") {
		t.Errorf("profiles_max_two trigger ineffective: %v", err)
	}
}

func TestRecoverLinkAndRedirects(t *testing.T) {
	e := newTestEnv(t, nil)
	alice := e.client()
	reg := e.register(alice, "Alice", "Europe/Paris")
	recToken := strings.TrimPrefix(reg.RecoveryURL, "http://capsule.example.test/recover/")

	// New browser without a session: the recovery link sets a cookie and redirects with 303.
	c2 := e.client()
	c2.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, data := e.do(c2, http.MethodGet, "/recover/"+recToken, nil, "", nil)
	if resp.StatusCode != 303 {
		t.Fatalf("/recover: status %d (%s), want 303", resp.StatusCode, data)
	}
	if loc := resp.Header.Get("Location"); loc != "http://capsule.example.test/c/"+e.token()+"/" {
		t.Errorf("Location = %q", loc)
	}
	xRobotsOK(t, resp)
	setCookieAttrs(t, resp)

	// Following the redirect with the cookie authenticates as Alice.
	c2.CheckRedirect = nil
	st := e.state(c2)
	prof := st["profile"].(map[string]any)
	if prof["id"] != reg.Profile.ID || prof["name"] != "Alice" {
		t.Errorf("recovery session: wrong profile %v", prof)
	}

	// Reusable: a 3rd browser can reuse the same link.
	c3 := e.client()
	c3.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, _ = e.do(c3, http.MethodGet, "/recover/"+recToken, nil, "", nil)
	if resp.StatusCode != 303 {
		t.Errorf("recovery link reuse: status %d", resp.StatusCode)
	}
	c3.CheckRedirect = nil
	if st := e.state(c3); st["profile"].(map[string]any)["id"] != reg.Profile.ID {
		t.Errorf("recovery link reuse: invalid session")
	}

	// Invalid token → neutral 404.
	c4 := e.client()
	resp, data = e.do(c4, http.MethodGet, "/recover/"+strings.Repeat("A", 43), nil, "", nil)
	if resp.StatusCode != 404 || string(data) != "Not found\n" {
		t.Errorf("invalid /recover: %d %q", resp.StatusCode, data)
	}
	xRobotsOK(t, resp)

	// No rate limit required; verifies that no Set-Cookie is set on an invalid link.
	if len(resp.Cookies()) != 0 {
		t.Errorf("cookie set on an invalid recovery link")
	}
}

func TestForwardedHeadersBehindProxy(t *testing.T) {
	// PUBLIC_URL not provided: recovery redirects use X-Forwarded-Proto/Host,
	// and the cookie becomes Secure with X-Forwarded-Proto: https.
	e := newTestEnv(t, func(m map[string]string) {
		delete(m, "PUBLIC_URL")
	})
	alice := e.client()
	reg := e.register(alice, "Alice", "Europe/Paris")
	recToken := reg.RecoveryURL[strings.LastIndex(reg.RecoveryURL, "/")+1:]
	// Without an explicit PUBLIC_URL, recoveryUrl uses the default http://localhost:<PORT>.
	if !strings.HasPrefix(reg.RecoveryURL, "http://localhost:8090/recover/") {
		t.Errorf("unexpected default recoveryUrl: %q", reg.RecoveryURL)
	}

	c2 := e.client()
	c2.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	req, _ := http.NewRequest(http.MethodGet, e.url("/recover/"+recToken), nil)
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("X-Forwarded-Host", "temporal-capsule.luxifer.fr")
	resp, err := c2.Do(req)
	if err != nil {
		t.Fatalf("recover via proxy: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 303 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	if loc := resp.Header.Get("Location"); loc != "https://temporal-capsule.luxifer.fr/c/"+e.token()+"/" {
		t.Errorf("Location via X-Forwarded-* = %q", loc)
	}
	ck := setCookieAttrs(t, resp)
	if ck["Secure"] != "true" {
		t.Errorf("cookie not Secure with X-Forwarded-Proto: https: %v", ck)
	}
}

func TestSecureCookieWithHTTPSPublicURL(t *testing.T) {
	e := newTestEnv(t, func(m map[string]string) {
		m["PUBLIC_URL"] = "https://temporal-capsule.luxifer.fr/"
	})
	if e.cfg.PublicURL != "https://temporal-capsule.luxifer.fr" {
		t.Errorf("PUBLIC_URL must lose its trailing slash: %q", e.cfg.PublicURL)
	}
	c := e.client()
	resp, data := e.doJSON(c, http.MethodPost, e.api("/register"), map[string]string{"name": "Alice", "timezone": "UTC"}, nil)
	if resp.StatusCode != 201 {
		t.Fatalf("registration: %d %s", resp.StatusCode, data)
	}
	ck := setCookieAttrs(t, resp)
	if ck["Secure"] != "true" {
		t.Errorf("cookie not Secure with https PUBLIC_URL: %v", ck)
	}
	var reg registerOut
	_ = json.Unmarshal(data, &reg)
	if !strings.HasPrefix(reg.RecoveryURL, "https://temporal-capsule.luxifer.fr/recover/") {
		t.Errorf("recoveryUrl: %q", reg.RecoveryURL)
	}
}

func TestFrontEmbeddedServing(t *testing.T) {
	e := newTestEnv(t, nil)
	tok := e.token()
	c := e.client()

	// /c/<token> → 308 /c/<token>/
	noRedirect := e.client()
	noRedirect.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, _ := e.do(noRedirect, http.MethodGet, "/c/"+tok, nil, "", nil)
	if resp.StatusCode != 308 {
		t.Errorf("/c/<token>: status %d, want 308", resp.StatusCode)
	}
	if loc := resp.Header.Get("Location"); loc != "/c/"+tok+"/" {
		t.Errorf("/c/<token> Location = %q", loc)
	}
	xRobotsOK(t, resp)

	// /c/<token>/ → index.html from web/dist
	resp, data := e.do(c, http.MethodGet, "/c/"+tok+"/", nil, "", nil)
	if resp.StatusCode != 200 || !strings.Contains(string(data), "Collection") || !strings.Contains(string(data), "./assets/index-abc123.js") {
		t.Errorf("/c/<token>/: %d %s", resp.StatusCode, data)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "text/html; charset=utf-8" {
		t.Errorf("index Content-Type = %q", ct)
	}
	xRobotsOK(t, resp)

	// Static files (explicit MIME types, including .js on Windows).
	cases := []struct {
		path, ct, contains string
	}{
		{"/c/" + tok + "/assets/index-abc123.js", "text/javascript; charset=utf-8", `console.log("collect")`},
		{"/c/" + tok + "/assets/style-789.css", "text/css; charset=utf-8", "body{color:#333}"},
		{"/c/" + tok + "/manifest.webmanifest", "application/manifest+json; charset=utf-8", "Temporal Capsule"},
		{"/c/" + tok + "/sw.js", "text/javascript; charset=utf-8", "addEventListener"},
		{"/c/" + tok + "/vendor/extra.txt", "text/plain; charset=utf-8", "nested dist file"},
	}
	for _, tc := range cases {
		resp, data := e.do(c, http.MethodGet, tc.path, nil, "", nil)
		if resp.StatusCode != 200 {
			t.Errorf("%s: status %d", tc.path, resp.StatusCode)
			continue
		}
		if got := resp.Header.Get("Content-Type"); got != tc.ct {
			t.Errorf("%s: Content-Type %q, want %q", tc.path, got, tc.ct)
		}
		if !strings.Contains(string(data), tc.contains) {
			t.Errorf("%s: unexpected content %q", tc.path, data)
		}
		xRobotsOK(t, resp)
	}
	resp, _ = e.do(c, http.MethodGet, "/c/"+tok+"/sw.js", nil, "", nil)
	if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("sw.js Cache-Control = %q", cc)
	}

	// Invalid token, unknown file, archive.html, traversal → neutral 404.
	for _, p := range []string{
		"/c/wrong-token/",
		"/c/wrong-token/assets/index-abc123.js",
		"/c/" + tok + "/unknown.js",
		"/c/" + tok + "/archive.html",
		"/c/" + tok + "/assets/../archive.html",
		"/c/" + tok + "/assets/",
		"/c/",
	} {
		resp, data := e.do(c, http.MethodGet, p, nil, "", nil)
		if resp.StatusCode != 404 {
			t.Errorf("%s: status %d (want 404), body %s", p, resp.StatusCode, data)
		}
		xRobotsOK(t, resp)
	}
}
