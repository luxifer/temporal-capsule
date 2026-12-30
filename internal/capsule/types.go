package capsule

// API JSON types (CONTRACT.md sections 3.3 to 3.6).
// Redacted entries use a dedicated type WITHOUT any content field:
// it is structurally impossible for text, caption, media,
// duration, updatedAt or URL to leak from it.

type profileView struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Timezone string `json:"timezone"`
}

type partnerView struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type readyState struct {
	Me      bool `json:"me"`
	Partner bool `json:"partner"`
	Both    bool `json:"both"`
}

type downloadInfo struct {
	URL       string `json:"url"`
	Filename  string `json:"filename"`
	SizeBytes int64  `json:"sizeBytes"`
	SHA256    string `json:"sha256"`
}

type openingInfo struct {
	Token string `json:"token"`
	URL   string `json:"url"`
}

type sealedPayload struct {
	Sealed   bool         `json:"sealed"`
	SealedAt string       `json:"sealedAt"`
	Download downloadInfo `json:"download"`
	Opening  openingInfo  `json:"opening"`
}

// unauthState is the response of /state without a session (strictly 4 fields).
type unauthState struct {
	Sealed       bool   `json:"sealed"`
	ProfileCount int    `json:"profileCount"`
	CanRegister  bool   `json:"canRegister"`
	OpenAt       string `json:"openAt"`
}

// authState is the response of /state with a session.
type authState struct {
	Sealed       bool          `json:"sealed"`
	ProfileCount int           `json:"profileCount"`
	CanRegister  bool          `json:"canRegister"`
	OpenAt       string        `json:"openAt"`
	Profile      profileView   `json:"profile"`
	Partner      *partnerView  `json:"partner"` // null if there is no partner
	Ready        *readyState   `json:"ready,omitempty"`
	SealedAt     string        `json:"sealedAt,omitempty"`
	Download     *downloadInfo `json:"download,omitempty"`
	Opening      *openingInfo  `json:"opening,omitempty"`
}

type registerResponse struct {
	Profile     profileView `json:"profile"`
	RecoveryURL string      `json:"recoveryUrl"`
}

type authorView struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ownEntryView is a complete memory, visible only to its author.
type ownEntryView struct {
	ID         string     `json:"id"`
	Kind       string     `json:"kind"`
	Text       string     `json:"text"`
	CreatedAt  string     `json:"createdAt"`
	UpdatedAt  string     `json:"updatedAt"`
	Timezone   string     `json:"timezone"`
	Author     authorView `json:"author"`
	Redacted   bool       `json:"redacted"`
	MediaURL   string     `json:"mediaUrl,omitempty"`
	MediaMime  string     `json:"mediaMime,omitempty"`
	DurationMs *int64     `json:"durationMs,omitempty"`
}

// redactedEntryView is the redacted view of a memory from the other profile.
// Allowed fields ONLY: id, kind, createdAt, timezone, author, redacted.
type redactedEntryView struct {
	ID        string     `json:"id"`
	Kind      string     `json:"kind"`
	CreatedAt string     `json:"createdAt"`
	Timezone  string     `json:"timezone"`
	Author    authorView `json:"author"`
	Redacted  bool       `json:"redacted"`
}

type timelineResponse struct {
	Profile profileView `json:"profile"`
	Entries []any       `json:"entries"`
}
