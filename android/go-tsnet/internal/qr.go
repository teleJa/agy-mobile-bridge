package internal

import (
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

// ParsedQR holds the validated target origin and optional one-time pairing code
// extracted from either a scanned desktop QR URL or a previously saved origin.
type ParsedQR struct {
	TargetOrigin string
	TargetHost   string
	PairCode     string
	HasPairCode  bool
}

var (
	tailscaleIPv4Prefix = netip.MustParsePrefix("100.64.0.0/10")
	tailscaleIPv6Prefix = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
	dnsLabelRe          = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	pairCodeRe          = regexp.MustCompile(`^[A-Za-z0-9_-]{8,256}$`)
)

// ParseQR validates and normalizes either:
//   - Full QR pairing URL: https://<host>.ts.net[:<port>]/pair#c=<base64url>
//   - Bare saved origin:   https://<host>.ts.net[:<port>][/]
//
// Only Tailscale MagicDNS (*.ts.net) hosts or Tailscale CGNAT/ULA IPs over HTTPS
// are accepted so scanned QR codes cannot direct the loopback proxy to arbitrary
// public or LAN targets.
func ParseQR(raw string) (ParsedQR, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ParsedQR{}, fmt.Errorf("二维码或连接地址不能为空")
	}
	if len(trimmed) > 2048 {
		return ParsedQR{}, fmt.Errorf("连接地址过长，请重新扫描桌面二维码")
	}
	if strings.ContainsAny(trimmed, "\\ \t\r\n") {
		return ParsedQR{}, fmt.Errorf("连接地址包含非法字符，请重新扫描桌面二维码")
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return ParsedQR{}, fmt.Errorf("连接地址包含控制字符，请重新扫描桌面二维码")
		}
	}

	u, err := url.Parse(trimmed)
	if err != nil {
		return ParsedQR{}, fmt.Errorf("无法解析连接地址：%w", err)
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return ParsedQR{}, fmt.Errorf("仅支持 HTTPS Tailscale 连接地址（必须以 https:// 开头）")
	}
	if u.User != nil {
		return ParsedQR{}, fmt.Errorf("连接地址不允许包含用户名或密码")
	}
	if u.RawQuery != "" {
		return ParsedQR{}, fmt.Errorf("连接地址不支持查询参数，请扫描桌面 Antigravity 二维码")
	}

	host, err := validateTailnetHostPort(u.Host)
	if err != nil {
		return ParsedQR{}, err
	}
	targetOrigin := "https://" + host

	path := u.Path
	fragment := strings.TrimSpace(u.Fragment)

	switch {
	case path == "" || path == "/":
		if fragment != "" {
			return ParsedQR{}, fmt.Errorf("非配对路径不允许携带配对参数，请扫描桌面完整二维码")
		}
		return ParsedQR{
			TargetOrigin: targetOrigin,
			TargetHost:   host,
			HasPairCode:  false,
		}, nil

	case path == "/pair" || path == "/pair/":
		if fragment == "" {
			return ParsedQR{}, fmt.Errorf("配对链接缺少配对码（#c=...），请在桌面端重新生成二维码")
		}
		values, err := url.ParseQuery(fragment)
		if err != nil {
			return ParsedQR{}, fmt.Errorf("配对链接中的配对参数格式无效")
		}
		code := strings.TrimSpace(values.Get("c"))
		if !pairCodeRe.MatchString(code) {
			return ParsedQR{}, fmt.Errorf("配对码格式无效，请在桌面端重新生成二维码")
		}
		return ParsedQR{
			TargetOrigin: targetOrigin,
			TargetHost:   host,
			PairCode:     code,
			HasPairCode:  true,
		}, nil

	default:
		return ParsedQR{}, fmt.Errorf("不支持的连接路径 %q，请扫描桌面 Antigravity 二维码", path)
	}
}

func validateTailnetHostPort(rawHost string) (string, error) {
	if rawHost == "" {
		return "", fmt.Errorf("连接地址缺少主机名")
	}

	hostname := rawHost
	portStr := ""
	if strings.HasPrefix(rawHost, "[") {
		h, p, err := net.SplitHostPort(rawHost)
		if err == nil {
			hostname = h
			portStr = p
		} else if strings.HasSuffix(rawHost, "]") {
			hostname = strings.TrimSuffix(strings.TrimPrefix(rawHost, "["), "]")
		} else {
			return "", fmt.Errorf("主机地址格式无效")
		}
	} else if strings.Contains(rawHost, ":") {
		h, p, err := net.SplitHostPort(rawHost)
		if err != nil {
			return "", fmt.Errorf("主机或端口格式无效")
		}
		hostname = h
		portStr = p
	}

	if portStr != "" {
		portNum, err := strconv.Atoi(portStr)
		if err != nil || portNum < 1 || portNum > 65535 || strconv.Itoa(portNum) != portStr {
			return "", fmt.Errorf("端口号无效（需在 1-65535 之间）")
		}
		// Match JS URL.origin / URL.host canonicalization (omit default 443).
		if portNum == 443 {
			portStr = ""
		}
	}

	canonicalHost, err := canonicalizeTailnetHost(hostname)
	if err != nil {
		return "", err
	}

	if portStr != "" {
		return net.JoinHostPort(canonicalHost, portStr), nil
	}
	if strings.Contains(canonicalHost, ":") {
		return "[" + canonicalHost + "]", nil
	}
	return canonicalHost, nil
}

func canonicalizeTailnetHost(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("连接地址缺少主机名")
	}

	if ip, err := netip.ParseAddr(trimmed); err == nil {
		if ip.Zone() != "" {
			return "", fmt.Errorf("Tailscale IP 不允许携带作用域后缀")
		}
		if tailscaleIPv4Prefix.Contains(ip) || tailscaleIPv6Prefix.Contains(ip) {
			return ip.String(), nil
		}
		return "", fmt.Errorf("仅允许连接 Tailscale 网络内的主机（*.ts.net 或 100.64.0.0/10）")
	}

	lower := strings.TrimSuffix(strings.ToLower(trimmed), ".")
	if len(lower) > 253 || !strings.HasSuffix(lower, ".ts.net") {
		return "", fmt.Errorf("仅允许连接 Tailscale MagicDNS 域名（*.ts.net）")
	}
	labels := strings.Split(lower, ".")
	// Require at least <node>.<tailnet>.ts.net (4 labels) or <sub.ts.net> (>=3 labels).
	if len(labels) < 3 {
		return "", fmt.Errorf("Tailscale 域名不完整，必须为 <主机名>.ts.net")
	}
	for _, label := range labels {
		if !dnsLabelRe.MatchString(label) {
			return "", fmt.Errorf("主机名包含非法字符：%q", label)
		}
	}
	return lower, nil
}
