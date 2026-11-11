//go:build xmlstreambench

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestParserFingerprintsAndRejections(t *testing.T) {
	for _, test := range []struct {
		name, xml string
		valid     bool
	}{
		{"namespace", `<?xml version="1.0"?><worksheet xmlns="urn:sheet" xmlns:r="urn:rel"><row r="1"><c r:id="key" t="inlineStr"><is><t>A &amp; B &#13;&#10; &#x4e2d;</t></is></c><c/><c><v>9007199254740993.000001</v></c></row></worksheet>`, true},
		{"text-pieces", `<a><b>before<![CDATA[&mid]]><!-- ignored -->after</b><b>line` + "\r\n" + `two</b><b xml:space="preserve"> </b></a>`, true},
		{"mismatched", `<a><b></a>`, false},
		{"truncated", `<a><b>tail`, false},
		{"unknown-entity", `<a>&notdefined;</a>`, false},
		{"doctype", `<!DOCTYPE a [<!ENTITY x SYSTEM "file:///not-read">]><a>&x;</a>`, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "input.xml")
			if err := os.WriteFile(path, []byte(test.xml), 0600); err != nil {
				t.Fatal(err)
			}
			goResult, goErr := scanGo(path)
			nativeResult, nativeErr := scanNative(path)
			saxResult, saxErr := scanSAX(path)
			if test.valid {
				if goErr != nil || nativeErr != nil || saxErr != nil || goResult != nativeResult || goResult != saxResult {
					t.Fatal(goResult, goErr, nativeResult, nativeErr, saxResult, saxErr)
				}
			} else if goErr == nil || nativeErr == nil || saxErr == nil {
				t.Fatal("invalid XML accepted", goErr, nativeErr, saxErr)
			}
		})
	}
}
