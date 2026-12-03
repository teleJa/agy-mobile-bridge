//go:build android && cgo

package main

/*
#include <stdlib.h>
*/
import "C"

import "unsafe"

//export AgyTsnetStart
func AgyTsnetStart(filesDir *C.char, hostname *C.char) *C.char {
	var dirStr, hostStr string
	if filesDir != nil {
		dirStr = C.GoString(filesDir)
	}
	if hostname != nil {
		hostStr = C.GoString(hostname)
	}
	return C.CString(apiStart(dirStr, hostStr))
}

//export AgyTsnetStop
func AgyTsnetStop() *C.char {
	return C.CString(apiStop())
}

//export AgyTsnetGetState
func AgyTsnetGetState() *C.char {
	return C.CString(apiGetState())
}

//export AgyTsnetConnectQr
func AgyTsnetConnectQr(qrRaw *C.char) *C.char {
	var raw string
	if qrRaw != nil {
		raw = C.GoString(qrRaw)
	}
	return C.CString(apiConnectQr(raw))
}

//export AgyTsnetDisconnectTarget
func AgyTsnetDisconnectTarget() *C.char {
	return C.CString(apiDisconnectTarget())
}

//export AgyTsnetProbeTarget
func AgyTsnetProbeTarget(targetOrigin *C.char) *C.char {
	var target string
	if targetOrigin != nil {
		target = C.GoString(targetOrigin)
	}
	return C.CString(apiProbeTarget(target))
}

//export AgyTsnetLogoutAndReset
func AgyTsnetLogoutAndReset() *C.char {
	return C.CString(apiLogoutAndReset())
}

//export AgyTsnetGetRecentLogs
func AgyTsnetGetRecentLogs(maxBytes C.int) *C.char {
	return C.CString(apiGetRecentLogs(int(maxBytes)))
}

//export AgyTsnetNotifyNetworkChanged
func AgyTsnetNotifyNetworkChanged() *C.char {
	return C.CString(apiNotifyNetworkChanged())
}

//export AgyTsnetCheckUpdate
func AgyTsnetCheckUpdate(targetOrigin *C.char, currentVersionCode C.int, deviceSdk C.int) *C.char {
	var target string
	if targetOrigin != nil {
		target = C.GoString(targetOrigin)
	}
	return C.CString(apiCheckUpdate(target, int(currentVersionCode), int(deviceSdk)))
}

//export AgyTsnetDownloadUpdate
func AgyTsnetDownloadUpdate(targetOrigin *C.char, expectedVersionCode C.int, expectedSha256 *C.char, expectedSize C.longlong) *C.char {
	var target, sha string
	if targetOrigin != nil {
		target = C.GoString(targetOrigin)
	}
	if expectedSha256 != nil {
		sha = C.GoString(expectedSha256)
	}
	return C.CString(apiDownloadUpdate(target, int(expectedVersionCode), sha, int64(expectedSize)))
}

//export AgyTsnetGetUpdateProgress
func AgyTsnetGetUpdateProgress() *C.char {
	return C.CString(apiGetUpdateProgress())
}

//export AgyTsnetCancelUpdate
func AgyTsnetCancelUpdate() *C.char {
	return C.CString(apiCancelUpdate())
}

//export AgyTsnetFreeString
func AgyTsnetFreeString(ptr *C.char) {
	if ptr != nil {
		C.free(unsafe.Pointer(ptr))
	}
}
