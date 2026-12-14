package dockerapi

import (
	"archive/tar"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"path"
	"strings"
)

// volumeStdout exposes binary stdout from Docker's non-TTY stream. Never copy
// stderr (which can contain private paths) to the destination or to logs.
type volumeStdout struct {
	r      io.Reader
	left   int64
	stderr bool
}

func (s *volumeStdout) Read(p []byte) (int, error) {
	for s.left == 0 {
		var header [8]byte
		if _, err := io.ReadFull(s.r, header[:]); err != nil {
			return 0, err
		}
		if header[1] != 0 || header[2] != 0 || header[3] != 0 {
			return 0, errors.New("invalid volume transfer stream")
		}
		size := int64(binary.BigEndian.Uint32(header[4:]))
		switch header[0] {
		case 1:
			s.left = size
		case 2:
			if size > 0 {
				s.stderr = true
			}
			if _, err := io.CopyN(io.Discard, s.r, size); err != nil {
				return 0, io.ErrUnexpectedEOF
			}
		default:
			return 0, errors.New("invalid volume transfer stream")
		}
	}
	if int64(len(p)) > s.left {
		p = p[:s.left]
	}
	n, err := s.r.Read(p)
	s.left -= int64(n)
	if err == io.EOF && s.left != 0 {
		err = io.ErrUnexpectedEOF
	}
	return n, err
}

type volumeSummary struct {
	entries int
	digest  [sha256.Size]byte
}

type volumeCountReader struct {
	io.Reader
	count int64
}

func (r *volumeCountReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	r.count += int64(n)
	return n, err
}

func volumeArchive(input io.Reader, output io.Writer, empty bool) (volumeSummary, error) {
	var result volumeSummary
	count := &volumeCountReader{Reader: input}
	r := tar.NewReader(count)
	var w *tar.Writer
	if output != nil {
		w = tar.NewWriter(output)
	}
	digest := sha256.New()
	// GNU tar visits sorted directories before their contents and emits hard
	// links after the linked regular file. Enforce this even on a broken peer.
	seen := map[string]byte{}
	nameBytes := 0
	for {
		before := count.count
		h, err := r.Next()
		if err == io.EOF {
			if count.count-before < 1024 || result.entries == 0 {
				return result, errors.New("incomplete volume archive")
			}
			break
		}
		if err != nil {
			return result, errors.New("invalid volume archive header")
		}
		name, ok := volumeEntryName(h.Name)
		if !ok || seen[name] != 0 || (name == "." && (result.entries != 0 || h.Typeflag != tar.TypeDir)) ||
			(name != "." && seen[path.Dir(name)] != tar.TypeDir) {
			return result, errors.New("unsafe volume archive path")
		}
		if empty && name != "." {
			return result, errors.New("destination volume already contains data")
		}
		nameBytes += len(name)
		if result.entries >= 1_000_000 || nameBytes > 64<<20 {
			return result, errors.New("volume exceeds transfer metadata limits")
		}
		switch h.Typeflag {
		case tar.TypeDir, tar.TypeReg, tar.TypeSymlink:
		case tar.TypeLink:
			link, ok := volumeEntryName(h.Linkname)
			if !ok || seen[link] != tar.TypeReg {
				return result, errors.New("unsupported volume hard link")
			}
		default:
			return result, errors.New("volume contains an unsupported file type")
		}
		attrs := map[string]string{}
		for key, value := range h.PAXRecords {
			switch {
			case key == "path", key == "linkpath", key == "mtime", key == "size", key == "uid", key == "gid", key == "uname", key == "gname":
			case strings.HasPrefix(key, "SCHILY.xattr."), strings.HasPrefix(key, "SCHILY.acl."):
				attrs[key] = value
			default:
				return result, errors.New("volume contains unsupported extended metadata")
			}
		}
		seen[name] = h.Typeflag
		result.entries++
		// Hash one JSON tuple per sorted header, then the exact file bytes.
		// Include binary xattr values losslessly (JSON strings replace invalid UTF-8).
		rawAttrs := map[string][]byte{}
		for key, val := range attrs {
			rawAttrs[key] = []byte(val)
		}
		header := []any{[]byte(name), h.Typeflag, h.Mode, h.Uid, h.Gid, h.Size, h.ModTime.Unix(), h.ModTime.Nanosecond(), []byte(h.Linkname), rawAttrs}
		if err := json.NewEncoder(digest).Encode(header); err != nil {
			return result, err
		}
		dest := io.Writer(digest)
		if w != nil {
			// Re-encode interpreted metadata instead of forwarding raw tar headers.
			// PAX is required for nanosecond timestamps and extended attributes.
			h.Format = tar.FormatPAX
			h.PAXRecords = attrs
			if err := w.WriteHeader(h); err != nil {
				return result, errors.New("could not write volume archive header")
			}
			dest = io.MultiWriter(w, digest)
		}
		if _, err := io.CopyN(dest, r, h.Size); err != nil {
			return result, errors.New("incomplete volume archive entry")
		}
	}
	// The helper writes 512-byte records, so there must be no hidden records
	// after the two EOF blocks. Reading through EOF also checks the transport.
	var trailing [1]byte
	if n, err := io.ReadFull(count, trailing[:]); n != 0 || err != io.EOF {
		return result, errors.New("unexpected trailing volume data")
	}
	if w != nil {
		if err := w.Close(); err != nil {
			return result, errors.New("could not finish writing volume archive")
		}
	}
	copy(result.digest[:], digest.Sum(nil))
	return result, nil
}

func volumeEntryName(raw string) (string, bool) {
	name := strings.TrimSuffix(raw, "/")
	if name == "." {
		return ".", true
	}
	name = strings.TrimPrefix(name, "./")
	return name, name != "" && name != "." && name != ".." && !strings.HasPrefix(name, "../") && !path.IsAbs(name) && path.Clean(name) == name && !strings.ContainsRune(name, 0)
}
