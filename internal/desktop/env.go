package desktop

import "strings"

var allowedChildEnv = map[string]bool{
	"HOME":                        true,
	"USER":                        true,
	"LOGNAME":                     true,
	"PATH":                        true,
	"SHELL":                       true,
	"TMPDIR":                      true,
	"TMP":                         true,
	"TEMP":                        true,
	"LANG":                        true,
	"LANGUAGE":                    true,
	"TZ":                          true,
	"DISPLAY":                     true,
	"WAYLAND_DISPLAY":             true,
	"WAYLAND_SOCKET":              true,
	"XAUTHORITY":                  true,
	"DBUS_SESSION_BUS_ADDRESS":    true,
	"AT_SPI_BUS_ADDRESS":          true,
	"XDG_RUNTIME_DIR":             true,
	"XDG_SESSION_TYPE":            true,
	"XDG_SESSION_ID":              true,
	"XDG_CURRENT_DESKTOP":         true,
	"XDG_SESSION_DESKTOP":         true,
	"XDG_CACHE_HOME":              true,
	"XDG_CONFIG_HOME":             true,
	"XDG_DATA_HOME":               true,
	"XDG_STATE_HOME":              true,
	"XDG_SEAT":                    true,
	"XDG_VTNR":                    true,
	"DESKTOP_SESSION":             true,
	"DESKTOP_STARTUP_ID":          true,
	"GNOME_DESKTOP_SESSION_ID":    true,
	"KDE_FULL_SESSION":            true,
	"HYPRLAND_INSTANCE_SIGNATURE": true,
	"SWAYSOCK":                    true,
	"NIRI_SOCKET":                 true,
	"I3SOCK":                      true,
}

func childEnv(environ []string) []string {
	out := make([]string, 0, len(environ))
	for _, kv := range environ {
		key, _, ok := strings.Cut(kv, "=")
		if !ok || !allowedChildEnv[key] {
			if !strings.HasPrefix(key, "LC_") {
				continue
			}
		}
		out = append(out, kv)
	}
	return out
}
