package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"unicode/utf16"
	"unicode/utf8"

	"work.tbruce.agymobile/go-tsnet/internal"
)

var (
	engineOnce sync.Once
	engineInst *internal.Engine
)

func getEngine() *internal.Engine {
	engineOnce.Do(func() {
		engineInst = internal.NewEngine()
	})
	return engineInst
}

// Required for -buildmode=c-shared on Android.
func main() {}

type okEnvelope struct {
	OK   bool `json:"ok"`
	Data any  `json:"data"`
}

type errEnvelope struct {
	OK    bool   `json:"ok"`
	Error string `json:"error"`
	Code  string `json:"code"`
}

func encodeOK(data any) string {
	return marshalJNISafeJSON(okEnvelope{OK: true, Data: data})
}

func encodeErr(err error) string {
	code := "INTERNAL_ERROR"
	msg := "未知错误"
	if err != nil {
		msg = err.Error()
		var engErr *internal.EngineError
		if errors.As(err, &engErr) && engErr.Code != "" {
			code = engErr.Code
		}
	}
	return marshalJNISafeJSON(errEnvelope{OK: false, Error: msg, Code: code})
}

// marshalJNISafeJSON encodes v as standard RFC 8259 JSON and escapes any
// non-BMP runes (> U+FFFF, 4-byte UTF-8 such as emojis) into UTF-16 surrogate
// pair escapes (\uXXXX\uYYYY). This guarantees the output is always valid
// JNI Modified UTF-8 so Android ART CheckJNI's NewStringUTF can never abort.
func marshalJNISafeJSON(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return `{"ok":false,"error":"JSON 序列化失败","code":"SERIALIZE_ERROR"}`
	}
	return escapeNonBMPForJNI(string(raw))
}

func escapeNonBMPForJNI(s string) string {
	needsEscape := false
	for _, r := range s {
		if r > 0xFFFF || r == 0 {
			needsEscape = true
			break
		}
	}
	if !needsEscape && utf8.ValidString(s) {
		return s
	}
	valid := strings.ToValidUTF8(s, "\uFFFD")
	var b strings.Builder
	b.Grow(len(valid) + 16)
	for _, r := range valid {
		switch {
		case r == 0:
			b.WriteString(`\u0000`)
		case r > 0xFFFF:
			r1, r2 := utf16.EncodeRune(r)
			fmt.Fprintf(&b, `\u%04x\u%04x`, r1, r2)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

func apiStart(filesDir, hostname string) string {
	snap, err := getEngine().Start(filesDir, hostname)
	if err != nil {
		return encodeErr(err)
	}
	return encodeOK(snap)
}

func apiStop() string {
	return encodeOK(getEngine().Stop())
}

func apiGetState() string {
	return encodeOK(getEngine().Snapshot())
}

func apiConnectQr(qrRaw string) string {
	res, err := getEngine().ConnectQr(qrRaw)
	if err != nil {
		return encodeErr(err)
	}
	return encodeOK(res)
}

func apiDisconnectTarget() string {
	return encodeOK(getEngine().DisconnectTarget())
}

func apiProbeTarget(targetOrigin string) string {
	res, err := getEngine().ProbeTarget(targetOrigin)
	if err != nil {
		return encodeErr(err)
	}
	return encodeOK(res)
}

func apiLogoutAndReset() string {
	snap, err := getEngine().LogoutAndReset()
	if err != nil {
		return encodeErr(err)
	}
	return encodeOK(snap)
}

func apiGetRecentLogs(maxBytes int) string {
	res, err := getEngine().GetRecentLogs(maxBytes)
	if err != nil {
		return encodeErr(err)
	}
	return encodeOK(res)
}

func apiNotifyNetworkChanged() string {
	return encodeOK(getEngine().NotifyNetworkChanged())
}

func apiCheckUpdate(targetOrigin string, currentVersionCode, deviceSdk int) string {
	res, err := getEngine().CheckUpdate(targetOrigin, currentVersionCode, deviceSdk)
	if err != nil {
		return encodeErr(err)
	}
	return encodeOK(res)
}

func apiDownloadUpdate(targetOrigin string, expectedVersionCode int, expectedSha256 string, expectedSize int64) string {
	res, err := getEngine().StartDownloadUpdate(targetOrigin, expectedVersionCode, expectedSha256, expectedSize)
	if err != nil {
		return encodeErr(err)
	}
	return encodeOK(res)
}

func apiGetUpdateProgress() string {
	return encodeOK(getEngine().GetUpdateProgress())
}

func apiCancelUpdate() string {
	return encodeOK(getEngine().CancelUpdate())
}
