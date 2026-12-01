#
# Vantage Tailscale: an optional add-on to the Vantage dashboard
# (luci-app-vantage). A provider tile (docs/TILES.md) with this router's
# tailnet as tailscaled reports it: its state, addresses, routes, exit
# node, home relay, warnings and the devices online. Read-only: a small
# service (vantage-tailnet, ucode under procd) runs as the account
# nobody, which tailscaled lets read its status and change nothing, asks
# tailscaled's LocalAPI for that status while someone looks at the tile,
# and publishes the ubus object vantage.tile.tailnet, which it answers
# from memory. Its own ACL group (vantage-tile-tailnet); no page, no
# setting, nothing written.
#
# This is free software, licensed under the GNU General Public License,
# version 3 or (at your option) any later version.
#

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-vantage-tailscale
PKG_VERSION:=1.2.3
PKG_RELEASE:=1
PKG_LICENSE:=GPL-3.0-or-later

LUCI_TITLE:=Vantage Tailscale tile
LUCI_DESCRIPTION:=Shows on the Vantage dashboard this router's Tailscale \
	state, as tailscaled reports it to the account nobody: its addresses, \
	subnet routes, exit node, DERP region, warnings and the devices online \
	with their addresses. Never the login link or keys. Changes nothing of \
	Tailscale's. Does not install Tailscale.
# The service (/usr/libexec/vantage/tailnet) and its module
# (/usr/share/ucode/vantage/tailnet.uc) read tailscaled's socket,
# /var/run/tailscale/tailscaled.sock, and nothing else. tailscale is not a
# dependency: the tile says when tailscaled is not running, and a
# Tailscale installed another way (its own static build) works as well.
# luci-app-vantage pulls in ucode already; it is listed because the
# service needs it.
LUCI_DEPENDS:=+luci-app-vantage +ucode +ucode-mod-socket +ucode-mod-ubus +ucode-mod-uloop
# the dashboard of this release or a newer one: an older one draws no list
LUCI_EXTRA_DEPENDS:=luci-app-vantage (>=$(PKG_VERSION))
LUCI_PKGARCH:=all
LUCI_MAINTAINER:=anothaDev <10740588+anothaDev@users.noreply.github.com>
LUCI_URL:=https://github.com/anothaDev/luci-theme-vantage

PKG_PO_VERSION:=$(PKG_VERSION)-r$(PKG_RELEASE)

# The package's default scripts stop and disable the service before it
# goes. Then ubusd and rpcd let go of what it brought: ubusd reads its
# publish rule (/usr/share/acl.d) on a hangup, rpcd the tile's group. No
# hangup on an upgrade (opkg: "postrm upgrade"; apk runs none).
define Package/luci-app-vantage-tailscale/postrm
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || {
	[ "$${1:-}" = upgrade ] || [ "$${PKG_UPGRADE:-}" = 1 ] || {
		killall -HUP ubusd 2>/dev/null
		killall -HUP rpcd 2>/dev/null
	}
}
exit 0
endef

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
