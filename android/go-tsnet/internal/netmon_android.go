//go:build android

package internal

import (
	"fmt"
	"log"
	"net"
	"sync"
	"time"

	"tailscale.com/net/netmon"
)

var androidNetmonOnce sync.Once

// registerAndroidNetmon registers a synthetic interface getter for Tailscale's
// netmon on Android. Android app UIDs cannot open NETLINK_ROUTE sockets, so
// stdlib net.Interfaces() fails with "netlinkrib: permission denied".
// A UDP dial performs no network I/O but makes the kernel select the active
// outbound source address for IPv4/IPv6.
func registerAndroidNetmon(logger *log.Logger) {
	androidNetmonOnce.Do(func() {
		netmon.RegisterInterfaceGetter(func() ([]netmon.Interface, error) {
			addrs := make([]net.Addr, 0, 2)
			if ip := probeOutboundIP("udp4", "8.8.8.8:53"); ip != nil {
				addrs = append(addrs, &net.IPNet{IP: ip, Mask: net.CIDRMask(32, 32)})
			}
			if ip := probeOutboundIP("udp6", "[2001:4860:4860::8888]:53"); ip != nil {
				addrs = append(addrs, &net.IPNet{IP: ip, Mask: net.CIDRMask(128, 128)})
			}
			if len(addrs) == 0 {
				return nil, fmt.Errorf("no outbound route found")
			}
			if logger != nil {
				logger.Printf("netmon interface getter: %v", addrs)
			}
			return []netmon.Interface{{
				Interface: &net.Interface{
					Name:  "android",
					MTU:   1500,
					Flags: net.FlagUp | net.FlagRunning,
				},
				AltAddrs: addrs,
			}}, nil
		})
	})
}

func probeOutboundIP(network, address string) net.IP {
	conn, err := net.DialTimeout(network, address, 2*time.Second)
	if err != nil {
		return nil
	}
	defer conn.Close()
	if udp, ok := conn.LocalAddr().(*net.UDPAddr); ok {
		return udp.IP
	}
	return nil
}
