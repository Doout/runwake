package dockerapi

import (
	"archive/tar"
	"bytes"
	"io"
	"strings"
	"testing"
	"time"
)

func fixtureArchive(t *testing.T, headers ...tar.Header) []byte {
	t.Helper()
	var data bytes.Buffer
	writer := tar.NewWriter(&data)
	for _, header := range headers {
		if err := writer.WriteHeader(&header); err != nil {
			t.Fatal(err)
		}
		if header.Size != 0 {
			if _, err := io.CopyN(writer, strings.NewReader("content"), header.Size); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return data.Bytes()
}

func TestTransferArchiveMetadata(t *testing.T) {
	root := tar.Header{Name: "./", Typeflag: tar.TypeDir, Mode: 0750, Uid: 123, Gid: 456, ModTime: time.Unix(823, 252), Format: tar.FormatPAX}
	file := tar.Header{Name: "./.hidden", Mode: 0640, Typeflag: tar.TypeReg, Size: 7, Xattrs: map[string]string{"user.test": "\xff"}, Format: tar.FormatPAX}
	empty := tar.Header{Name: "./empty/", Mode: 0700, Typeflag: tar.TypeDir}
	link := tar.Header{Name: "./link", Typeflag: tar.TypeSymlink, Linkname: ".hidden"}
	hard := tar.Header{Name: "./hard", Typeflag: tar.TypeLink, Linkname: "./.hidden"}
	original := fixtureArchive(t, root, file, empty, link, hard)
	var copyData bytes.Buffer
	want, err := volumeArchive(bytes.NewReader(original), &copyData, false)
	if err != nil {
		t.Fatal(err)
	}
	got, err := volumeArchive(&copyData, nil, false)
	if got != want || err != nil || got.entries != 5 {
		t.Fatalf("readback mismatch: %v", err)
	}
	root.Uid++
	different := fixtureArchive(t, root, file, empty, link, hard)
	changed, err := volumeArchive(bytes.NewReader(different), nil, false)
	if err != nil || changed == want {
		t.Fatal("root ownership change went undetected")
	}
}

func TestTransferArchiveRejectsUnsafeOrIncompleteInput(t *testing.T) {
	root := tar.Header{Name: ".", Typeflag: tar.TypeDir}
	secret := tar.Header{Name: "private-name", Typeflag: tar.TypeReg, Size: 7}
	link := tar.Header{Name: "link", Typeflag: tar.TypeSymlink, Linkname: ".."}
	full := fixtureArchive(t, root, secret)
	for name, data := range map[string][]byte{
		"partial end marker": full[:len(full)-512],
		"trailing input":     append(bytes.Clone(full), 1),
		"truncated file":     full[:1026],
		"alternate root":     fixtureArchive(t, tar.Header{Name: "./other", Typeflag: tar.TypeDir}),
		"absolute name":      fixtureArchive(t, root, tar.Header{Name: "/private-name", Typeflag: tar.TypeReg}),
		"escape":             fixtureArchive(t, root, tar.Header{Name: "./../private-name", Typeflag: tar.TypeReg}),
		"link ancestor":      fixtureArchive(t, root, link, tar.Header{Name: "link/private-name", Typeflag: tar.TypeReg}),
		"link target":        fixtureArchive(t, root, link, tar.Header{Name: "hard", Typeflag: tar.TypeLink, Linkname: "link"}),
		"duplicate":          fixtureArchive(t, root, secret, secret),
		"special file":       fixtureArchive(t, root, tar.Header{Name: "private-name", Typeflag: tar.TypeFifo}),
	} {
		t.Run(name, func(t *testing.T) {
			_, err := volumeArchive(bytes.NewReader(data), io.Discard, false)
			if err == nil || strings.Contains(err.Error(), "private-name") {
				t.Fatalf("unexpected error %v", err)
			}
		})
	}
	if _, err := volumeArchive(bytes.NewReader(full), nil, true); err == nil {
		t.Fatal("accepted non-empty destination")
	}
}

func TestVolumeExecBinaryOutput(t *testing.T) {
	var frames bytes.Buffer
	frames.Write(dockerFrame(1, "a\x00"))
	frames.Write(dockerFrame(2, "secret"))
	frames.Write(dockerFrame(1, "b"))
	stream := &volumeStdout{r: &frames}
	b, err := io.ReadAll(stream)
	if err != nil || !stream.stderr || string(b) != "a\x00b" {
		t.Fatalf("unexpected decoded stream")
	}
	truncated := dockerFrame(1, "secret")
	if _, err := io.ReadAll(&volumeStdout{r: bytes.NewReader(truncated[:len(truncated)-1])}); err == nil {
		t.Fatal("accepted incomplete stream")
	}
}
