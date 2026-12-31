#!/usr/bin/env bash
# daemon.sh start|stop|status — the isolated daemon only.
. "$(dirname "$0")/env.sh"
case "$1" in
  start)
    [ -f "$M0_HOME/config.json" ] || printf '{"version":1,"daemon":{"listen":"127.0.0.1:%s","relay":{"enabled":false}},"pluginsEnabled":true}\n' "$M0_PORT" > "$M0_HOME/config.json"
    p daemon start --timeout 120 ;;
  stop) p daemon stop ;;
  status) p daemon status ;;
esac
