package jsjson

import "testing"

func TestParseDiagnosticsMatchNode(t *testing.T) {
	for _, test := range []struct{ input, want string }{
		{"", "Unexpected end of JSON input"},
		{"{", "Expected property name or '}' in JSON at position 1 (line 1 column 2)"},
		{`{"a":1,}`, "Expected double-quoted property name in JSON at position 7 (line 1 column 8)"},
		{`{"a"`, "Expected ':' after property name in JSON at position 4 (line 1 column 5)"},
		{`{"a":1 x}`, "Expected ',' or '}' after property value in JSON at position 7 (line 1 column 8)"},
		{"[1", "Expected ',' or ']' after array element in JSON at position 2 (line 1 column 3)"},
		{"[01]", "Unexpected number in JSON at position 2 (line 1 column 3)"},
		{"t\"", "Unexpected string in JSON at position 1 (line 1 column 2)"},
		{"1e-", "Exponent part is missing a number in JSON at position 3 (line 1 column 4)"},
		{"\"\\u12xZ\"", "Bad Unicode escape in JSON at position 5 (line 1 column 6)"},
		{"\"\\Ā\"", "Unexpected token 'Ā', \"\"\\Ā\"\" is not valid JSON"},
		{"\"😀\"x", "Unexpected non-whitespace character after JSON at position 4 (line 1 column 5)"},
		{"\r\n{\r\na", "Expected property name or '}' in JSON at position 5 (line 3 column 1)"},
		{"undefined", "\"undefined\" is not valid JSON"},
		{"[1,]", "Unexpected token ']', \"[1,]\" is not valid JSON"},
		{"                  x123456789012345678901234567890", "Unexpected token 'x', ...\"          x123456789\"... is not valid JSON"},
	} {
		t.Run(test.input, func(t *testing.T) {
			_, err := ParseWithDiagnostics(test.input)
			if err == nil || err.Error() != test.want {
				t.Fatalf("diagnostic = %v, want %q", err, test.want)
			}
			if _, err := Parse(test.input); err != ErrSyntax {
				t.Fatalf("Parse error = %v, want %v", err, ErrSyntax)
			}
		})
	}
}
