/**
 * Secure-context shim for plain-HTTP deployments of the web frontend.
 *
 * When accessed over plain HTTP (e.g., http://<SERVER_IP> without TLS),
 * browsers mark the origin as a non-secure context and omit two APIs:
 *
 *   - crypto.randomUUID  (missing => app-shell throws during module evaluation)
 *   - navigator.clipboard (missing => copy actions throw)
 *
 * nginx-deploy.conf injects this classic script before the module bundle via
 * sub_filter. Over HTTPS (secure context), this shim is a complete no-op.
 */
(function installSecureContextShim() {
  "use strict";
  var g = typeof window !== "undefined" ? window : globalThis;

  // --- crypto.randomUUID ---------------------------------------------------
  var c = g.crypto;
  if (c && typeof c.randomUUID !== "function") {
    var HEX = "0123456789abcdef";
    c.randomUUID = function randomUUID() {
      var bytes = new Uint8Array(16);
      c.getRandomValues(bytes);
      // RFC 4122 v4 shape: version nibble + variant bits.
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      var hex = "";
      for (var i = 0; i < 16; i++) {
        var b = bytes[i];
        hex += HEX[b >> 4] + HEX[b & 15];
      }
      return (
        hex.slice(0, 8) + "-" +
        hex.slice(8, 12) + "-" +
        hex.slice(12, 16) + "-" +
        hex.slice(16, 20) + "-" +
        hex.slice(20, 32)
      );
    };
  }

  // --- navigator.clipboard --------------------------------------------------
  var nav = g.navigator;
  if (nav && !nav.clipboard) {
    var legacyCopy = function (text) {
      var host = g.document;
      if (!host) return false;
      var ta = host.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.opacity = "0";
      host.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = host.execCommand("copy"); } catch (e) { ok = false; }
      host.body.removeChild(ta);
      return ok;
    };
    Object.defineProperty(nav, "clipboard", {
      configurable: true,
      value: {
        writeText: function (text) {
          return Promise.resolve(legacyCopy(String(text)));
        },
        readText: function () {
          return Promise.resolve("");
        },
      },
    });
  }
})();
