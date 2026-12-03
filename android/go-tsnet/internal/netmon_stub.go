//go:build !android

package internal

import "log"

// registerAndroidNetmon is a no-op off Android; desktop/Linux kernels allow
// standard netlink/interface enumeration directly.
func registerAndroidNetmon(_ *log.Logger) {}
