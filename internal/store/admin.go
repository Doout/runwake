package store

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"unicode/utf8"

	"golang.org/x/crypto/bcrypt"
)

const MaxAdminPasswordBytes = 72

var (
	ErrAdminExists             = errors.New("administrator already configured")
	ErrInvalidAdminCredentials = errors.New("invalid administrator credentials")
	errInvalidAdminRecord      = errors.New("invalid administrator credential file")

	adminUsername  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$`)
	bcryptEncoding = base64.NewEncoding("./ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789").WithPadding(base64.NoPadding).Strict()
)

type AdminStore struct {
	path string
}

type adminRecord struct {
	Username     string `json:"username"`
	PasswordHash string `json:"passwordHash"`
}

func OpenAdminStore(dataDir string) (*AdminStore, error) {
	if dataDir == "" {
		return nil, errors.New("data directory is required")
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, err
	}
	s := &AdminStore{path: filepath.Join(dataDir, "administrator.json")}
	_, err := s.Configured()
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (s *AdminStore) load() (*adminRecord, error) {
	info, err := os.Lstat(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || (runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0) {
		return nil, errInvalidAdminRecord
	}
	f, err := os.Open(s.path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	const maxRecordBytes = 1024
	body, err := io.ReadAll(io.LimitReader(f, maxRecordBytes+1))
	if err != nil {
		return nil, err
	}
	var record adminRecord
	if len(body) > maxRecordBytes || json.Unmarshal(body, &record) != nil ||
		!adminUsername.MatchString(record.Username) || !validAdminHash(record.PasswordHash) {
		return nil, errInvalidAdminRecord
	}
	return &record, nil
}

// bcrypt.Cost checks the cost but does not decode the salt or digest. Reject
// malformed records and cap verification work before making them available.
func validAdminHash(hash string) bool {
	if len(hash) != 60 || (!strings.HasPrefix(hash, "$2a$") && !strings.HasPrefix(hash, "$2b$")) || hash[6] != '$' {
		return false
	}
	cost, err := bcrypt.Cost([]byte(hash))
	if err != nil || cost < bcrypt.DefaultCost || cost > 14 {
		return false
	}
	salt, saltErr := bcryptEncoding.DecodeString(hash[7:29])
	digest, digestErr := bcryptEncoding.DecodeString(hash[29:])
	return saltErr == nil && len(salt) == 16 && digestErr == nil && len(digest) == 23
}

func (s *AdminStore) Configured() (bool, error) {
	record, err := s.load()
	return record != nil, err
}

func validAdminPassword(password string) bool {
	return len(password) <= MaxAdminPasswordBytes && utf8.ValidString(password) && utf8.RuneCountInString(password) >= 12
}

func (s *AdminStore) Create(username, password string) error {
	configured, err := s.Configured()
	if err != nil {
		return err
	}
	if configured {
		return ErrAdminExists
	}
	if !adminUsername.MatchString(username) {
		return fmt.Errorf("%w: username must be 1–64 ASCII characters, begin with a letter or digit, and contain only letters, digits, dots, underscores, hyphens or @", ErrInvalidAdminCredentials)
	}
	if !validAdminPassword(password) {
		return fmt.Errorf("%w: password must be valid UTF-8 with at least 12 characters and at most 72 bytes", ErrInvalidAdminCredentials)
	}
	if strings.TrimSpace(password) == "" {
		return fmt.Errorf("%w: password must contain a non-whitespace character", ErrInvalidAdminCredentials)
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	dir := filepath.Dir(s.path)
	f, err := os.CreateTemp(dir, ".administrator-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(f.Name()) }()

	// Link the completed file into place. Concurrent processes can neither see a
	// partial record nor overwrite the first administrator.
	if err = json.NewEncoder(f).Encode(adminRecord{Username: username, PasswordHash: string(hash)}); err != nil {
		_ = f.Close()
		return err
	}
	if err = f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	if err = os.Link(f.Name(), s.path); err != nil {
		if errors.Is(err, os.ErrExist) {
			if _, checkErr := s.load(); checkErr != nil {
				return checkErr
			}
			return ErrAdminExists
		}
		return err
	}
	if runtime.GOOS == "windows" {
		return nil
	}
	d, err := os.Open(dir) //nolint:gosec // parent directory of the configured credential file.
	if err != nil {
		return err
	}
	defer func() { _ = d.Close() }()
	return d.Sync()
}

// Fingerprint identifies the current credential record without exposing it.
func (s *AdminStore) Fingerprint() ([sha256.Size]byte, error) {
	record, err := s.load()
	if err != nil || record == nil {
		return [sha256.Size]byte{}, err
	}
	return adminFingerprint(record), nil
}

func adminFingerprint(record *adminRecord) [sha256.Size]byte {
	return sha256.Sum256([]byte(record.Username + "\x00" + record.PasswordHash))
}

func (s *AdminStore) Authenticate(username, password string) (bool, error) {
	ok, _, err := s.AuthenticateWithFingerprint(username, password)
	return ok, err
}

func (s *AdminStore) AuthenticateWithFingerprint(username, password string) (bool, [sha256.Size]byte, error) {
	record, err := s.load()
	if err != nil || record == nil || !validAdminPassword(password) {
		return false, [sha256.Size]byte{}, err
	}
	err = bcrypt.CompareHashAndPassword([]byte(record.PasswordHash), []byte(password))
	if errors.Is(err, bcrypt.ErrMismatchedHashAndPassword) {
		return false, [sha256.Size]byte{}, nil
	}
	return username == record.Username && err == nil, adminFingerprint(record), err
}
