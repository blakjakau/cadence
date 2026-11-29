package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/parser"
	"go/printer"
	"go/scanner"
	"go/token"
	"net/http"
	"path/filepath"
)

type FormatRequest struct {
	Path    string `json:"path"`
	Content string `json:"content"`
}

type FormatResponse struct {
	OK      bool   `json:"ok"`
	Content string `json:"content,omitempty"`
	Error   string `json:"error,omitempty"`
}

// formatHandler formats Go source content in memory using go/printer (the same
// formatter underlying gofmt) and returns the result. The file is not read
// from or written to disk; the caller supplies the content and receives the
// formatted content back. Only .go files are supported; any other extension
// returns { ok: false, error: "unsupported" }.
func formatHandler(w http.ResponseWriter, r *http.Request) {
	if !checkRequestAuthorization(r) {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}

	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req FormatRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	resp := formatGoContent(req.Path, req.Content)

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(resp)
}

// formatGoContent formats Go source content in memory and returns the
// canonical formatted bytes.
func formatGoContent(path, content string) FormatResponse {
	if filepath.Ext(path) != ".go" {
		return FormatResponse{OK: false, Error: "unsupported"}
	}

	fset := token.NewFileSet()
	formatted, err := formatGoSource(fset, path, []byte(content))
	if err != nil {
		return FormatResponse{OK: false, Error: fmt.Sprintf("format: %v", err)}
	}

	return FormatResponse{OK: true, Content: string(formatted)}
}

// formatGoSource parses src as a Go file and returns the canonical formatted
// bytes. It mirrors go/format.Source for a single file.
func formatGoSource(fset *token.FileSet, filename string, src []byte) ([]byte, error) {
	f, err := parser.ParseFile(fset, filename, src, parser.ParseComments)
	if err != nil {
		if list, ok := err.(scanner.ErrorList); ok {
			// Only the first error is meaningful for a format failure.
			err = list[0]
		}
		return nil, err
	}

	var buf bytes.Buffer
	config := printer.Config{Mode: printer.UseSpaces | printer.TabIndent, Tabwidth: 8}
	if err := config.Fprint(&buf, fset, f); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
