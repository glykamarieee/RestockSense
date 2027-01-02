/*
 * RestockSense - ESP32 + HX711 Load Cell Firmware
 *
 * Wiring (38-pin ESP32 DevKit):
 *   HX711 VCC -> 3V3 (Pin 1, antenna end)
 *   HX711 GND -> GND
 *   HX711 DT  -> GPIO 32
 *   HX711 SCK -> GPIO 33
 *
 * Wi-Fi Setup Portal (matches SafeDegrees flow):
 *   - On first boot (or if saved Wi-Fi fails), starts WPA2 hotspot "RestockSense"
 *   - Each device makes its own hotspot password the first time. Read it in the Serial Monitor
 *     (115200 baud) or send "HOTSPOT" over Serial, then write it on the device
 *   - Captive portal at http://192.168.4.1 (or http://restocksense.local/wifi when connected)
 *   - Hold onboard BOOT button (GPIO 0) for 3s, or send "RESET_WIFI" over Serial, to reset Wi-Fi
 */

#include <WiFi.h>
#include <ESPmDNS.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <Preferences.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include "HX711.h"

// ---------- Pins ----------
const int LOADCELL_DOUT_PIN  = 32;
const int LOADCELL_SCK_PIN   = 33;
const int WIFI_RESET_BTN_PIN = 0;  // Onboard BOOT button (hold 3s to reset Wi-Fi)

// ---------- Wi-Fi Portal Config ----------
const char* AP_SSID   = "RestockSense";
const char* MDNS_NAME = "restocksense";

WebServer server(80);
DNSServer dnsServer;
Preferences prefs;
HX711 scale;

String savedSsid = "";
String savedPass = "";
String cloudUrl  = "";
String deviceKey = "";
String hotspotPass = "";
bool isCaptivePortalActive = false;

// ---------- Load Cell State ----------
float calibrationFactor = -7050.0f;  // Adjust after calibrating with a known weight
float currentWeightGrams = 0.0f;
long currentRawReading = 0;
unsigned long lastScaleReadMs = 0;
unsigned long lastScaleSuccessMs = 0;
unsigned long lastCloudPushMs = 0;
unsigned long lastSerialLogMs = 0;

// ---------- Responsiveness tuning ----------
const unsigned long CLOUD_PUSH_MS = 300;   // how often readings are sent while the weight is changing
const unsigned long CLOUD_IDLE_MS = 5000;  // how often while it is steady (keeps free hosting within its limits)
const float CLOUD_CHANGE_GRAMS = 1.0f;     // a change this big counts as the weight changing
const float SNAP_GRAMS = 5.0f;            // changes bigger than this show instantly
const float SMOOTHING = 0.5f;             // 0..1, higher = less smoothing for small noise

bool isHx711Connected() {
  return (lastScaleSuccessMs > 0 && (millis() - lastScaleSuccessMs < 5000));
}

// ---------- Helpers ----------
String jsonString(const char* s) {
  String out = "\"";
  for (; *s; s++) {
    char c = *s;
    if (c == '"' || c == '\\') { out += '\\'; out += c; }
    else if ((uint8_t)c < 0x20) out += ' ';
    else out += c;
  }
  return out + "\"";
}

void sendJson(const String& j) {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.send(200, "application/json", j);
}

String htmlAttrEscape(String s) {
  s.replace("&", "&amp;");
  s.replace("'", "&#39;");
  s.replace("\"", "&quot;");
  s.replace("<", "&lt;");
  s.replace(">", "&gt;");
  return s;
}

// ---------- Wi-Fi Scan & Portal ----------
int performReliableWifiScan() {
  if (WiFi.status() != WL_CONNECTED) {
    WiFi.disconnect(false, false);
    delay(120);
  }
  WiFi.scanDelete();
  int n = WiFi.scanNetworks(false, false, false, 300);
  if (n < 0) {
    delay(150);
    n = WiFi.scanNetworks(false, false);
  }
  return n;
}

String buildWifiScanJson() {
  int n = performReliableWifiScan();
  String activeSsid = (WiFi.status() == WL_CONNECTED) ? WiFi.SSID() : "";
  String json = "[";
  bool first = true;
  for (int i = 0; i < n; i++) {
    String rawSsid = WiFi.SSID(i);
    if (rawSsid.length() == 0) continue;
    bool duplicate = false;
    for (int j = 0; j < i; j++) {
      if (WiFi.SSID(j) == rawSsid) { duplicate = true; break; }
    }
    if (duplicate) continue;

    bool isConnectedNet = (activeSsid.length() > 0 && rawSsid == activeSsid);
    bool secured = (WiFi.encryptionType(i) != WIFI_AUTH_OPEN);
    if (!first) json += ",";
    first = false;
    json += "{\"ssid\":" + jsonString(rawSsid.c_str()) +
            ",\"rssi\":" + String(WiFi.RSSI(i)) +
            ",\"secured\":" + String(secured ? "true" : "false") +
            ",\"connected\":" + String(isConnectedNet ? "true" : "false") + "}";
  }
  json += "]";
  return json;
}

void handleWifiScanJson() {
  sendJson(buildWifiScanJson());
}

/** This device's own hotspot password. Made once and kept, so it is never in the code. */
void loadHotspotPassword() {
  if (hotspotPass.length() >= 8) return;
  hotspotPass = prefs.getString("ap_pass", "");
  if (hotspotPass.length() >= 8) return;
  // 32 letters and numbers that are hard to mix up, so every one is equally likely.
  const char letters[] = "abcdefghjkmnpqrstuvwxyz23456789A";
  hotspotPass = "";
  for (int i = 0; i < 12; i++) hotspotPass += letters[esp_random() & 31];
  prefs.putString("ap_pass", hotspotPass);
}

void printHotspotPassword() {
  Serial.print("[WiFiManager] Hotspot password: "); Serial.println(hotspotPass);
}

void startCaptivePortalAp() {
  WiFi.mode(WIFI_AP_STA);  // the radio has to be on for truly random numbers
  loadHotspotPassword();
  WiFi.softAP(AP_SSID, hotspotPass.c_str());
  WiFi.setTxPower(WIFI_POWER_15dBm);
  dnsServer.start(53, "*", WiFi.softAPIP());
  isCaptivePortalActive = true;
  Serial.println("\n==========================================");
  Serial.println("[WiFiManager] Setup Hotspot Active.");
  Serial.print("[WiFiManager] Connect phone to Wi-Fi: "); Serial.println(AP_SSID);
  printHotspotPassword();
  Serial.print("[WiFiManager] Then open: http://"); Serial.println(WiFi.softAPIP());
  Serial.println("==========================================");
}

bool connectToSavedWifi(unsigned long timeoutMs = 12000, bool keepHotspotAlive = false) {
  if (savedSsid.length() == 0) return false;
  WiFi.mode((keepHotspotAlive || isCaptivePortalActive) ? WIFI_AP_STA : WIFI_STA);
  WiFi.setTxPower(WIFI_POWER_15dBm);
  WiFi.disconnect(false, false);
  delay(100);
  WiFi.begin(savedSsid.c_str(), savedPass.c_str());
  Serial.printf("Connecting to 2.4GHz Wi-Fi '%s'", savedSsid.c_str());
  unsigned long startMs = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - startMs < timeoutMs)) {
    if (isCaptivePortalActive) dnsServer.processNextRequest();
    delay(250);
    Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    String ipStr = WiFi.localIP().toString();
    if (!keepHotspotAlive) {
      isCaptivePortalActive = false;
      dnsServer.stop();
    }
    if (MDNS.begin(MDNS_NAME)) MDNS.addService("http", "tcp", 80);
    Serial.printf("Wi-Fi Connected! IP: http://%s  (http://%s.local/wifi)\n", ipStr.c_str(), MDNS_NAME);
    return true;
  }
  WiFi.disconnect(false, false);
  Serial.printf("Failed to connect to '%s'\n", savedSsid.c_str());
  return false;
}

void clearSavedWifiAndStartPortal(const char* reason) {
  Serial.printf("[WiFiManager] Clearing saved Wi-Fi (%s)\n", reason);
  savedSsid = "";
  savedPass = "";
  prefs.putString("wifi_ssid", "");
  prefs.putString("wifi_pass", "");
  WiFi.disconnect(false, true);
  delay(150);
  startCaptivePortalAp();
}

void checkBootButtonWifiReset() {
  static unsigned long pressStartMs = 0;
  static bool triggered = false;
  if (digitalRead(WIFI_RESET_BTN_PIN) == LOW) {
    if (pressStartMs == 0) { pressStartMs = millis(); triggered = false; }
    else if (!triggered && (millis() - pressStartMs >= 3000)) {
      triggered = true;
      clearSavedWifiAndStartPortal("BOOT button held 3s");
    }
  } else {
    pressStartMs = 0;
    triggered = false;
  }
}

void checkSerialCommands() {
  if (!Serial.available()) return;
  String cmd = Serial.readStringUntil('\n');
  cmd.trim();
  if (cmd.equalsIgnoreCase("RESET_WIFI")) {
    clearSavedWifiAndStartPortal("Serial RESET_WIFI");
  } else if (cmd.equalsIgnoreCase("HOTSPOT")) {
    loadHotspotPassword();
    printHotspotPassword();
  } else if (cmd.equalsIgnoreCase("TARE")) {
    if (scale.wait_ready_timeout(500)) {
      scale.tare(10);
      prefs.putLong("tare_offset", scale.get_offset());
      prefs.putBool("has_tare", true);
      lastScaleSuccessMs = millis();
      Serial.println("[HX711] Scale tared and saved.");
    }
  } else if (cmd.startsWith("WIFI:")) {
    int comma = cmd.indexOf(',', 5);
    if (comma > 5) {
      savedSsid = cmd.substring(5, comma);
      savedSsid.trim();
      savedPass = cmd.substring(comma + 1);
      prefs.putString("wifi_ssid", savedSsid);
      prefs.putString("wifi_pass", savedPass);
      if (!connectToSavedWifi(12000, false)) startCaptivePortalAp();
    }
  }
}

void handleWifiPortalPage() {
  int n = performReliableWifiScan();
  String activeSsid = (WiFi.status() == WL_CONNECTED) ? WiFi.SSID() : "";
  String netButtons = "";
  int shownCount = 0;
  for (int i = 0; i < n; i++) {
    String ssid = WiFi.SSID(i);
    if (ssid.length() == 0) continue;
    bool duplicate = false;
    for (int j = 0; j < i; j++) {
      if (WiFi.SSID(j) == ssid) { duplicate = true; break; }
    }
    if (duplicate) continue;
    shownCount++;
    int rssi = WiFi.RSSI(i);
    bool secured = (WiFi.encryptionType(i) != WIFI_AUTH_OPEN);
    bool isConn = (activeSsid.length() > 0 && ssid == activeSsid);
    String sigQuality = (rssi >= -65) ? "Strong" : ((rssi >= -78) ? "Good" : "Weak");
    String jsSafeSsid = jsonString(ssid.c_str());
    jsSafeSsid = jsSafeSsid.substring(1, jsSafeSsid.length() - 1);
    jsSafeSsid.replace("'", "\\'");
    netButtons += "<button type='button' class='net' onclick=\"selectNet('" + jsSafeSsid + "')\">"
                  "<span>" + (secured ? "&#128274; " : "&#128246; ") + htmlAttrEscape(ssid) +
                  (isConn ? " <b style='color:#1d4ed8'>(Connected)</b>" : "") + "</span>"
                  "<small>" + sigQuality + " (" + String(rssi) + " dBm)</small></button>";
  }
  if (shownCount <= 0) {
    netButtons = "<p class='empty'>No 2.4GHz networks found yet. Tap <b>Rescan 2.4GHz Wi-Fi</b> above or type your Wi-Fi name below.</p>";
  }

  String statusBanner = (WiFi.status() == WL_CONNECTED)
      ? ("&#9989; Connected to <b>" + htmlAttrEscape(WiFi.SSID()) + "</b> (IP: <b>" + WiFi.localIP().toString() + "</b>)")
      : ("&#128246; Setup Mode Active (Hotspot: <b>" + String(AP_SSID) + "</b> &bull; 192.168.4.1)");

  String html = "<!DOCTYPE html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
                "<title>RestockSense Wi-Fi Setup</title><style>"
                "body{font-family:sans-serif;background:#f0f6ff;color:#0f172a;margin:0;padding:16px}"
                ".card{background:#fff;border-radius:14px;padding:20px;max-width:430px;margin:10px auto;box-shadow:0 2px 10px #0002}"
                "h2{margin:0 0 8px;color:#1e3a8a;font-size:20px}"
                "label{display:block;font-weight:700;font-size:13px;margin:12px 0 4px}"
                "input[type=text],input[type=password]{width:100%;padding:10px;border:1px solid #cbd5e1;border-radius:8px;box-sizing:border-box;font-size:14px}"
                ".net{display:flex;justify-content:space-between;align-items:center;width:100%;text-align:left;padding:10px 12px;margin:6px 0;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;cursor:pointer;font-weight:600;color:#1e3a8a;font-size:13.5px}"
                ".net:hover,.net.sel{background:#dbeafe;border-color:#2563eb}"
                ".rescan{background:#e2e8f0;color:#1e293b;border:none;border-radius:8px;padding:7px 12px;font-size:12px;font-weight:700;cursor:pointer}"
                ".save{width:100%;margin-top:16px;padding:13px;background:#2563eb;color:#fff;border:none;border-radius:10px;font-size:15px;font-weight:700;cursor:pointer}"
                ".save:disabled{background:#94a3b8;cursor:wait}"
                ".msg{display:none;margin-top:14px;padding:12px;border-radius:10px;font-size:13.5px;line-height:1.4;font-weight:600}"
                ".msg.wait{display:block;background:#fef9c3;color:#854d0e;border:1px solid #fde047}"
                ".msg.ok{display:block;background:#dcfce7;color:#14532d;border:1px solid #86efac}"
                ".msg.err{display:block;background:#fee2e2;color:#991b1b;border:1px solid #fca5a5}"
                ".empty{font-size:12.5px;color:#64748b;padding:8px 0}"
                ".back{display:block;text-align:center;margin-top:14px;color:#1d4ed8;text-decoration:none;font-size:13px;font-weight:600}"
                "</style></head><body><div class='card'>"
                "<h2>RestockSense Wi-Fi Setup</h2>"
                "<p id='topStatus' style='font-size:12.5px;background:#eff6ff;padding:9px 11px;border-radius:8px;margin:8px 0'>" + statusBanner + "</p>"
                "<div style='display:flex;justify-content:space-between;align-items:center;margin-top:12px'>"
                "<label style='margin:0'>Nearby 2.4GHz Wi-Fi Networks:</label>"
                "<button type='button' id='scanBtn' class='rescan' onclick='rescanWifi()'>&#128260; Rescan 2.4GHz Wi-Fi</button>"
                "</div>"
                "<div id='netList' style='max-height:220px;overflow-y:auto;margin-top:6px'>" + netButtons + "</div>"
                "<form id='wifiForm' method='POST' action='/wifi-save' onsubmit='return submitWifi(event)'>"
                "<label>Wi-Fi Name (2.4GHz SSID)</label>"
                "<input id='ssid' name='ssid' type='text' value='" + htmlAttrEscape(savedSsid) + "' placeholder='Tap a network above or type SSID' required>"
                "<label>Wi-Fi Password</label>"
                "<input id='pass' name='pass' type='password' placeholder='" + String(savedPass.length() > 0 ? "Saved. Leave blank to keep it" : "Enter Wi-Fi password (blank if open)") + "'>"
                "<label style='font-weight:400;font-size:12px;margin-top:6px'><input type='checkbox' onchange=\"document.getElementById('pass').type=this.checked?'text':'password'\"> Show password</label>"
                "<label>Cloud Website URL (optional)</label>"
                "<input id='cloud' name='cloud' type='text' value='" + htmlAttrEscape(cloudUrl) + "' placeholder='https://your-app.vercel.app'>"
                "<label>Device Key (optional)</label>"
                "<input id='dkey' name='dkey' type='password' placeholder='" + String(deviceKey.length() > 0 ? "Saved. Leave blank to keep it" : "Leave blank if none") + "'>"
                "<button id='saveBtn' class='save' type='submit'>Save &amp; Connect</button>"
                "</form>"
                "<div id='resultBox' class='msg'></div>"
                "<a class='back' href='/data'>View Scale JSON (/data)</a>"
                "</div>"
                "<script>"
                "function selectNet(s){document.getElementById('ssid').value=s;document.getElementById('pass').focus();}"
                "async function rescanWifi(){"
                " const btn=document.getElementById('scanBtn'),list=document.getElementById('netList');"
                " btn.disabled=true;btn.textContent='Scanning 2.4GHz...';"
                " list.innerHTML='<p class=\"empty\">Scanning nearby 2.4GHz Wi-Fi networks...</p>';"
                " try{"
                "  const r=await fetch('/wifi-scan');const nets=await r.json();"
                "  if(!nets||!nets.length){list.innerHTML='<p class=\"empty\">No 2.4GHz networks found. Move closer to router or type SSID below.</p>';}"
                "  else{list.innerHTML=nets.map(n=>{"
                "   const q=n.rssi>=-65?'Strong':(n.rssi>=-78?'Good':'Weak');"
                "   const lock=n.secured?'&#128274; ':'&#128246; ';"
                "   const conn=n.connected?' <b style=\"color:#1d4ed8\">(Connected)</b>':'';"
                "   const safe=n.ssid.replace(/\\\\/g,'\\\\\\\\').replace(/'/g,\"\\\\'\");"
                "   return `<button type='button' class='net' onclick=\"selectNet('${safe}')\"><span>${lock}${n.ssid}${conn}</span><small>${q} (${n.rssi} dBm)</small></button>`;"
                "  }).join('');}"
                " }catch(e){list.innerHTML='<p class=\"empty\">Scan failed. Make sure you are connected to " + String(AP_SSID) + ".</p>';}"
                " btn.disabled=false;btn.innerHTML='&#128260; Rescan 2.4GHz Wi-Fi';"
                "}"
                "async function submitWifi(ev){"
                " ev.preventDefault();"
                " const ssid=document.getElementById('ssid').value.trim();"
                " const pass=document.getElementById('pass').value;"
                " const cloud=document.getElementById('cloud').value.trim();"
                " const dkey=document.getElementById('dkey').value.trim();"
                " const box=document.getElementById('resultBox'),btn=document.getElementById('saveBtn');"
                " if(!ssid)return false;"
                " btn.disabled=true;btn.textContent='Connecting to '+ssid+'...';"
                " box.className='msg wait';"
                " box.innerHTML='&#9203; Connecting to <b>'+ssid+'</b>... Testing credentials (up to 12 seconds)...';"
                " try{"
                "  const body='ssid='+encodeURIComponent(ssid)+'&pass='+encodeURIComponent(pass)+'&cloud='+encodeURIComponent(cloud)+'&dkey='+encodeURIComponent(dkey);"
                "  const r=await fetch('/wifi-save?format=json',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body});"
                "  const j=await r.json();"
                "  if(j.connected){"
                "   box.className='msg ok';"
                "   box.innerHTML='&#9989; <b>Successfully Connected!</b><br>Network: <b>'+j.ssid+'</b><br>ESP32 IP: <b>http://'+j.ip+'</b> (or http://" + String(MDNS_NAME) + ".local)';"
                "   document.getElementById('topStatus').innerHTML='&#9989; Connected to <b>'+j.ssid+'</b> (IP: <b>'+j.ip+'</b>)';"
                "  }else{"
                "   box.className='msg err';"
                "   box.innerHTML='&#10060; <b>Failed to Connect to \"'+ssid+'\"</b><br>'+(j.message||'Please check your Wi-Fi password and make sure it is a 2.4GHz network.');"
                "  }"
                " }catch(e){"
                "  box.className='msg err';"
                "  box.innerHTML='&#9888; Connection test interrupted. Refresh this page to verify.';"
                " }"
                " btn.disabled=false;btn.textContent='Save & Connect';"
                " return false;"
                "}"
                "</script></body></html>";
  server.send(200, "text/html", html);
}

void handleWifiSave() {
  // The page never shows a saved password or key, so a blank one means: keep it.
  String oldSsid = savedSsid;
  if (server.hasArg("ssid")) { savedSsid = server.arg("ssid"); savedSsid.trim(); }
  if (server.hasArg("pass") && (server.arg("pass").length() > 0 || savedSsid != oldSsid)) { savedPass = server.arg("pass"); }
  if (server.hasArg("cloud")) { cloudUrl = server.arg("cloud"); cloudUrl.trim(); while (cloudUrl.endsWith("/")) cloudUrl.remove(cloudUrl.length() - 1); }
  if (server.hasArg("dkey") && server.arg("dkey").length() > 0) { deviceKey = server.arg("dkey"); deviceKey.trim(); }
  prefs.putString("wifi_ssid", savedSsid);
  prefs.putString("wifi_pass", savedPass);
  prefs.putString("cloud_url", cloudUrl);
  prefs.putString("cloud_key", deviceKey);

  bool wantsJson = (server.hasArg("format") && server.arg("format") == "json") ||
                   (server.header("Accept").indexOf("application/json") >= 0);

  bool connected = connectToSavedWifi(12000, true);
  String ipStr = connected ? WiFi.localIP().toString() : "";
  if (!connected) startCaptivePortalAp();

  String msg = connected
    ? ("Successfully connected to " + savedSsid + " (IP: " + ipStr + ")")
    : ("Failed to connect to " + savedSsid + ". Please check the password and make sure it is a 2.4GHz Wi-Fi network.");

  if (wantsJson) {
    String json = "{\"success\":" + String(connected ? "true" : "false") +
                  ",\"connected\":" + String(connected ? "true" : "false") +
                  ",\"ssid\":" + jsonString(savedSsid.c_str()) +
                  ",\"ip\":" + jsonString(ipStr.c_str()) +
                  ",\"message\":" + jsonString(msg.c_str()) + "}";
    sendJson(json);
    return;
  }
  server.sendHeader("Location", "/wifi");
  server.send(303, "text/plain", "");
}

// ---------- Sensor API ----------
void handleDataJson() {
  String ipStr = (WiFi.status() == WL_CONNECTED) ? WiFi.localIP().toString() : WiFi.softAPIP().toString();
  String json = "{\"weightGrams\":" + String(currentWeightGrams, 2) +
                ",\"raw\":" + String(currentRawReading) +
                ",\"calibrationFactor\":" + String(calibrationFactor, 2) +
                ",\"hx711Ready\":" + String(isHx711Connected() ? "true" : "false") +
                ",\"wifiConnected\":" + String(WiFi.status() == WL_CONNECTED ? "true" : "false") +
                ",\"ssid\":" + jsonString(WiFi.SSID().c_str()) +
                ",\"ip\":" + jsonString(ipStr.c_str()) + "}";
  sendJson(json);
}

void handleTare() {
  if (!scale.wait_ready_timeout(500)) {
    sendJson("{\"success\":false,\"message\":\"HX711 not ready\"}");
    return;
  }
  scale.tare(10);
  prefs.putLong("tare_offset", scale.get_offset());
  prefs.putBool("has_tare", true);
  lastScaleSuccessMs = millis();
  currentWeightGrams = 0.0f;
  sendJson("{\"success\":true,\"message\":\"Scale tared and saved\"}");
}

void handleCalibrate() {
  if (!scale.wait_ready_timeout(500)) {
    sendJson("{\"success\":false,\"message\":\"HX711 not ready\"}");
    return;
  }
  if (!server.hasArg("grams")) {
    sendJson("{\"success\":false,\"message\":\"Missing grams parameter\"}");
    return;
  }
  float knownGrams = server.arg("grams").toFloat();
  if (knownGrams <= 0.0f) {
    sendJson("{\"success\":false,\"message\":\"grams must be > 0\"}");
    return;
  }
  double netRaw = scale.get_value(10);
  float newFactor = (float)(netRaw / (double)knownGrams);
  if (fabs(newFactor) < 5.0f) {
    sendJson("{\"success\":false,\"message\":\"Invalid reading (place known weight on scale first)\"}");
    return;
  }
  calibrationFactor = newFactor;
  scale.set_scale(calibrationFactor);
  prefs.putFloat("cal_factor", calibrationFactor);
  currentWeightGrams = scale.get_units(5);
  String json = "{\"success\":true,\"calibrationFactor\":" + String(calibrationFactor, 2) +
                ",\"weightGrams\":" + String(currentWeightGrams, 2) +
                ",\"message\":\"Calibrated to " + String(knownGrams, 1) + " g\"}";
  sendJson(json);
}

const char DASHBOARD_HTML[] PROGMEM = R"rawliteral(
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>RestockSense — Handsoap Monitor</title>
<style>
  :root{--bg:#0b1120;--panel:#111827;--panel2:#1e293b;--border:#263248;--text:#f1f5f9;--muted:#94a3b8;--accent:#38bdf8;--full:#22c55e;--half:#f59e0b;--empty:#ef4444;}
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,-apple-system,sans-serif;background:radial-gradient(circle at top right,#172554 0%,var(--bg) 55%);color:var(--text);min-height:100vh;padding:18px}
  .wrap{max-width:960px;margin:0 auto}
  header{display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;align-items:center;margin-bottom:16px;padding-bottom:14px;border-bottom:1px solid var(--border)}
  h1{font-size:22px;display:flex;align-items:center;gap:10px}
  .sub{font-size:12.5px;color:var(--muted);margin-top:2px}
  .pill{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;padding:4px 10px;border-radius:999px;background:var(--panel2);border:1px solid var(--border)}
  .dot{width:8px;height:8px;border-radius:50%;background:var(--muted)}
  .dot.ok{background:var(--full);box-shadow:0 0 8px var(--full)}
  .dot.err{background:var(--empty)}
  .dot.warn{background:var(--half)}
  .grid{display:grid;grid-template-columns:1.1fr 1fr;gap:16px;margin-bottom:16px}
  @media(max-width:780px){.grid{grid-template-columns:1fr}}
  .card{background:rgba(17,24,39,.92);border:1px solid var(--border);border-radius:14px;padding:18px}
  .ct{font-size:11.5px;text-transform:uppercase;letter-spacing:.6px;color:var(--muted);font-weight:700;margin-bottom:12px;display:flex;justify-content:space-between;align-items:center}
  .hero{display:flex;align-items:center;gap:18px;margin:4px 0 12px}
  .bottle{width:92px;height:146px;flex-shrink:0}
  .badge{display:inline-block;padding:5px 14px;border-radius:8px;font-size:17px;font-weight:800;letter-spacing:.7px;margin-bottom:6px}
  .b-full{background:rgba(34,197,94,.18);color:#4ade80;border:1px solid rgba(34,197,94,.45)}
  .b-half{background:rgba(245,158,11,.18);color:#fbbf24;border:1px solid rgba(245,158,11,.45)}
  .b-empty{background:rgba(239,68,68,.18);color:#f87171;border:1px solid rgba(239,68,68,.45)}
  .wrow{display:flex;align-items:baseline;gap:8px}
  .wnum{font-size:40px;font-weight:800;font-variant-numeric:tabular-nums}
  .wunit{font-size:17px;color:var(--muted);font-weight:600}
  .meta{display:flex;flex-wrap:wrap;gap:14px;margin-top:8px;font-size:12.5px;color:var(--muted)}
  .meta strong{color:var(--text);font-family:monospace}
  .btns{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
  button{border:none;border-radius:8px;padding:8px 13px;font-size:13px;font-weight:600;cursor:pointer}
  .b1{background:var(--accent);color:#082f49}
  .b2{background:var(--panel2);color:var(--text);border:1px solid var(--border)}
  .bw{background:var(--half);color:#451a03}
  .track{width:100%;height:13px;background:var(--panel2);border-radius:999px;overflow:hidden;margin:10px 0 6px;border:1px solid var(--border)}
  .fill{height:100%;width:0%;background:var(--full);transition:width .2s,background .2s}
  .zones{display:flex;justify-content:space-between;font-size:11px;color:var(--muted);margin-bottom:12px}
  .fg{display:grid;grid-template-columns:1fr 1fr;gap:10px}
  .f label{display:block;font-size:11px;color:var(--muted);margin-bottom:4px;font-weight:600}
  .f input{width:100%;background:var(--bg);border:1px solid var(--border);color:var(--text);padding:7px 10px;border-radius:8px;font-size:13px}
  .cwrap{margin-top:6px;background:var(--bg);border:1px solid var(--border);border-radius:10px;padding:8px}
  .cwrap svg{width:100%;height:130px;display:block}
  .msg{margin-top:8px;font-size:12.5px;color:var(--muted);min-height:18px}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>RestockSense <span class="pill"><span id="cdot" class="dot"></span><span id="ctxt">Connecting...</span></span></h1>
      <div class="sub">Handsoap Dispenser Monitor · 200ms Live Polling</div>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button id="pbtn" class="b2" onclick="togglePause()">Pause</button>
      <a href="/wifi" style="text-decoration:none"><button class="b2" type="button">Wi-Fi Portal</button></a>
      <a href="/data" target="_blank" style="text-decoration:none"><button class="b2" type="button">Raw JSON</button></a>
    </div>
  </header>

  <div class="grid">
    <div class="card">
      <div class="ct"><span id="dtitle">Handsoap Dispenser</span><span class="pill"><span id="hdot" class="dot"></span><span id="htxt">HX711: --</span></span></div>
      <div class="hero">
        <svg class="bottle" viewBox="0 0 100 155">
          <defs><clipPath id="bc"><rect x="20" y="45" width="60" height="98" rx="14"/></clipPath></defs>
          <rect x="44" y="8" width="12" height="18" rx="2" fill="#94a3b8"/>
          <path d="M44 10L72 10L76 16L56 16Z" fill="#cbd5e1"/>
          <rect x="38" y="26" width="24" height="12" rx="3" fill="#64748b"/>
          <rect x="34" y="38" width="32" height="8" rx="2" fill="#475569"/>
          <g clip-path="url(#bc)">
            <rect x="20" y="45" width="60" height="98" fill="#1e293b"/>
            <rect id="liq" x="20" y="143" width="60" height="0" fill="#22c55e" style="transition:y .2s,height .2s,fill .2s"/>
          </g>
          <rect x="20" y="45" width="60" height="98" rx="14" fill="none" stroke="#94a3b8" stroke-width="2.5"/>
          <text id="bpct" x="50" y="102" text-anchor="middle" fill="#f8fafc" font-size="15" font-weight="800">0%</text>
        </svg>
        <div>
          <div id="lbadge" class="badge b-empty">EMPTY</div>
          <div class="wrow"><span id="netg" class="wnum">0.0</span><span class="wunit">g soap</span></div>
          <div class="meta">
            <div>Total: <strong id="totg">0.0 g</strong></div>
            <div>Raw ADC: <strong id="rawv">0</strong></div>
          </div>
        </div>
      </div>
      <div class="btns">
        <button id="tbtn" class="bw" onclick="tareScale()">Tare (Zero Scale)</button>
        <button class="b1" onclick="fetchData()">Refresh Now</button>
      </div>
      <div id="amsg" class="msg"></div>
    </div>

    <div class="card">
      <div class="ct"><span>Soap Level Thresholds</span><span id="ldesc" style="font-size:11.5px;color:var(--muted)">Refill needed</span></div>
      <div class="track"><div id="sbar" class="fill"></div></div>
      <div class="zones">
        <span>EMPTY (0-<span id="le">15</span>%)</span>
        <span>HALF (<span id="lhl">15</span>-<span id="lhh">50</span>%)</span>
        <span>FULL (&gt;<span id="lf">50</span>%)</span>
      </div>
      <div class="fg">
        <div class="f"><label>Dispenser Name</label><input id="iname" type="text" value="Handsoap Dispenser" oninput="saveCfg()"></div>
        <div class="f"><label>Full Soap Weight (g)</label><input id="fullg" type="number" value="500" min="1" oninput="saveCfg()"></div>
        <div class="f"><label>Empty Bottle Weight (g)</label><input id="botg" type="number" value="0" min="0" oninput="saveCfg()"></div>
        <div class="f"><label>Half Threshold (%)</label><input id="hpct" type="number" value="50" min="1" max="99" oninput="saveCfg()"></div>
        <div class="f"><label>Empty Threshold (%)</label><input id="epct" type="number" value="15" min="0" max="98" oninput="saveCfg()"></div>
      </div>
    </div>
  </div>

  <div class="card">
    <div class="ct"><span>Live Weight History (200ms)</span><span id="ninfo" style="font-family:monospace;font-size:11px">Wi-Fi: --</span></div>
    <div class="cwrap"><svg viewBox="0 0 800 130" preserveAspectRatio="none"><polyline id="cline" fill="none" stroke="#38bdf8" stroke-width="2.5" points="0,120 800,120"/></svg></div>
  </div>
</div>
<script>
const HMAX=50;let hist=[],paused=false,lastG=0;
function loadCfg(){['iname','fullg','botg','hpct','epct'].forEach(k=>{const v=localStorage.getItem('rs_'+k);if(v!==null)document.getElementById(k).value=v;});updLbl();}
function updLbl(){document.getElementById('dtitle').textContent=document.getElementById('iname').value||'Handsoap Dispenser';const e=+document.getElementById('epct').value||15,h=+document.getElementById('hpct').value||50;document.getElementById('le').textContent=e;document.getElementById('lhl').textContent=e;document.getElementById('lhh').textContent=h;document.getElementById('lf').textContent=h;}
function saveCfg(){['iname','fullg','botg','hpct','epct'].forEach(k=>localStorage.setItem('rs_'+k,document.getElementById(k).value));updLbl();updUI(lastG);}
function togglePause(){paused=!paused;document.getElementById('pbtn').textContent=paused?'Resume':'Pause';}
function updUI(g){
  lastG=g;const full=Math.max(1,+document.getElementById('fullg').value||500),bot=Math.max(0,+document.getElementById('botg').value||0);
  const ht=+document.getElementById('hpct').value||50,et=+document.getElementById('epct').value||15;
  const net=Math.max(0,g-bot),pct=Math.min(100,Math.max(0,Math.round((net/full)*100)));
  document.getElementById('netg').textContent=net.toFixed(1);
  document.getElementById('totg').textContent=g.toFixed(1)+' g';
  document.getElementById('bpct').textContent=pct+'%';
  const fh=(pct/100)*98,liq=document.getElementById('liq'),bar=document.getElementById('sbar'),b=document.getElementById('lbadge'),d=document.getElementById('ldesc');
  liq.setAttribute('y',(143-fh).toFixed(1));liq.setAttribute('height',fh.toFixed(1));bar.style.width=pct+'%';
  if(pct<=et){b.className='badge b-empty';b.textContent='EMPTY';d.textContent='Refill handsoap now';liq.setAttribute('fill','#ef4444');bar.style.background='#ef4444';}
  else if(pct<=ht){b.className='badge b-half';b.textContent='HALF';d.textContent='Soap getting low';liq.setAttribute('fill','#f59e0b');bar.style.background='#f59e0b';}
  else{b.className='badge b-full';b.textContent='FULL';d.textContent='Soap level is good';liq.setAttribute('fill','#22c55e');bar.style.background='#22c55e';}
}
function draw(){if(hist.length<2)return;const mn=Math.min(...hist,0),mx=Math.max(...hist,10),sp=Math.max(1,mx-mn);document.getElementById('cline').setAttribute('points',hist.map((v,i)=>((i/(HMAX-1))*800).toFixed(1)+','+(120-((v-mn)/sp)*108).toFixed(1)).join(' '));}
async function fetchData(){
  try{const r=await fetch('/data',{cache:'no-store'});const d=await r.json();
    document.getElementById('cdot').className='dot ok';document.getElementById('ctxt').textContent='Online ('+(d.ip||'')+')';
    document.getElementById('hdot').className=d.hx711Ready?'dot ok':'dot warn';
    document.getElementById('htxt').textContent=d.hx711Ready?'HX711: Ready':'HX711: Not Ready';
    const g=Number(d.weightGrams||0);document.getElementById('rawv').textContent=d.raw??0;
    document.getElementById('ninfo').textContent='Wi-Fi: '+(d.ssid||'--')+' · Cal: '+(d.calibrationFactor??'--');
    updUI(g);hist.push(Math.max(0,g-(+document.getElementById('botg').value||0)));if(hist.length>HMAX)hist.shift();draw();
  }catch(e){document.getElementById('cdot').className='dot err';document.getElementById('ctxt').textContent='Offline';}
}
async function tareScale(){
  const btn=document.getElementById('tbtn'),m=document.getElementById('amsg');btn.disabled=true;m.textContent='Taring...';
  try{const r=await fetch('/tare',{method:'POST'});const j=await r.json();m.textContent=j.message||'Done';fetchData();}
  catch(e){m.textContent='Tare failed';}btn.disabled=false;
}
loadCfg();fetchData();setInterval(()=>{if(!paused)fetchData();},200);
</script>
</body>
</html>
)rawliteral";

void handleDashboardPage() {
  server.send_P(200, "text/html", DASHBOARD_HTML);
}

void handleRoot() {
  if (isCaptivePortalActive) handleWifiPortalPage();
  else handleDashboardPage();
}

void setup() {
  Serial.begin(115200);
  pinMode(WIFI_RESET_BTN_PIN, INPUT_PULLUP);

  prefs.begin("restocksense", false);
  savedSsid = prefs.getString("wifi_ssid", "");
  savedPass = prefs.getString("wifi_pass", "");
  cloudUrl  = prefs.getString("cloud_url", "");
  deviceKey = prefs.getString("cloud_key", "");
  calibrationFactor = prefs.getFloat("cal_factor", 494.29f);
  if (fabs(calibrationFactor) < 5.0f) {
    calibrationFactor = 494.29f;
    prefs.putFloat("cal_factor", calibrationFactor);
  }

  // Initialize HX711
  scale.begin(LOADCELL_DOUT_PIN, LOADCELL_SCK_PIN);
  scale.set_scale(calibrationFactor);
  if (prefs.getBool("has_tare", false)) {
    scale.set_offset(prefs.getLong("tare_offset", 0));
    Serial.println("[HX711] Loaded saved tare offset.");
  } else if (scale.wait_ready_timeout(1000)) {
    scale.tare();
    prefs.putLong("tare_offset", scale.get_offset());
    prefs.putBool("has_tare", true);
    Serial.println("[HX711] Ready and tared.");
  } else {
    Serial.println("[HX711] Not detected yet—check DT (GPIO32) & SCK (GPIO33).");
  }

  WiFi.setAutoReconnect(true);
  if (!connectToSavedWifi(12000)) {
    startCaptivePortalAp();
  }

  server.on("/", handleRoot);
  server.on("/dashboard", handleDashboardPage);
  server.on("/wifi", handleWifiPortalPage);
  server.on("/wifi-scan", handleWifiScanJson);
  server.on("/wifi-save", HTTP_POST, handleWifiSave);
  server.on("/data", handleDataJson);
  server.on("/tare", HTTP_POST, handleTare);
  server.on("/calibrate", HTTP_POST, handleCalibrate);
  server.on("/generate_204", handleWifiPortalPage);
  server.on("/hotspot-detect.html", handleWifiPortalPage);
  server.on("/ncsi.txt", handleWifiPortalPage);
  server.onNotFound(handleWifiPortalPage);
  server.begin();
}

void loop() {
  server.handleClient();

  if (isCaptivePortalActive) {
    dnsServer.processNextRequest();
    if (WiFi.status() == WL_CONNECTED) {
      isCaptivePortalActive = false;
      dnsServer.stop();
      WiFi.mode(WIFI_STA);
      Serial.print("[WiFiManager] Connected to saved Wi-Fi! IP: ");
      Serial.println(WiFi.localIP());
    }
  }

  static unsigned long lastWifiRetryMs = 0;
  static unsigned long wifiLostSinceMs = 0;
  if (savedSsid.length() > 0 && WiFi.status() != WL_CONNECTED) {
    if (wifiLostSinceMs == 0) wifiLostSinceMs = millis();
    if (millis() - lastWifiRetryMs >= 20000) {
      lastWifiRetryMs = millis();
      WiFi.disconnect(false, false);
      if (!isCaptivePortalActive && (millis() - wifiLostSinceMs >= 60000)) {
        startCaptivePortalAp();
      }
      WiFi.begin(savedSsid.c_str(), savedPass.c_str());
    }
  } else {
    wifiLostSinceMs = 0;
  }

  // Read HX711 as soon as a new sample is ready (~10 per second), without blocking.
  // One raw read per sample; a light filter smooths noise but jumps straight to
  // big changes (bottle placed/removed, refill) so there is no lag.
  if (scale.is_ready()) {
    long r = scale.read();
    if (r != 0 && r != -1) {
      lastScaleReadMs = millis();
      currentRawReading = r;
      float factor = scale.get_scale();
      float grams = (factor != 0.0f) ? (float)(r - scale.get_offset()) / factor : 0.0f;
      if (lastScaleSuccessMs == 0 || fabs(grams - currentWeightGrams) > SNAP_GRAMS) {
        currentWeightGrams = grams;
      } else {
        currentWeightGrams += (grams - currentWeightGrams) * SMOOTHING;
      }
      lastScaleSuccessMs = millis();
      if (millis() - lastSerialLogMs >= 500) {
        lastSerialLogMs = millis();
        Serial.printf("[HX711] Weight: %.2f g (raw: %ld)\n", currentWeightGrams, currentRawReading);
      }
    }
  }

  // Push telemetry to the cloud website over one kept-alive connection: several times a
  // second while the weight is changing, and every few seconds while it is steady
  static float lastPushedGrams = 0.0f;
  bool weightChanged = fabs(currentWeightGrams - lastPushedGrams) >= CLOUD_CHANGE_GRAMS;
  if (cloudUrl.length() > 0 && WiFi.status() == WL_CONNECTED && (millis() - lastCloudPushMs >= (weightChanged ? CLOUD_PUSH_MS : CLOUD_IDLE_MS))) {
    lastCloudPushMs = millis();
    lastPushedGrams = currentWeightGrams;
    String endpoint = cloudUrl + "/api/telemetry";
    String ipStr = WiFi.localIP().toString();
    String payload = "{\"deviceKey\":" + jsonString(deviceKey.length() > 0 ? deviceKey.c_str() : "restocksense-01") +
                     ",\"weightGrams\":" + String(currentWeightGrams, 2) +
                     ",\"raw\":" + String(currentRawReading) +
                     ",\"calibrationFactor\":" + String(calibrationFactor, 2) +
                     ",\"hx711Ready\":" + String(isHx711Connected() ? "true" : "false") +
                     ",\"wifiConnected\":true" +
                     ",\"ssid\":" + jsonString(WiFi.SSID().c_str()) +
                     ",\"ip\":" + jsonString(ipStr.c_str()) + "}";

    // Reuse one connection between pushes: a fresh HTTPS handshake each time took 1-2 s
    // and blocked scale reads. The HTTPClient/clients are static so keep-alive survives.
    static HTTPClient http;
    static WiFiClientSecure secureClient;
    static WiFiClient plainClient;
    static String connectedEndpoint = "";
    bool began = true;
    if (connectedEndpoint != endpoint || !http.connected()) {
      http.end();
      http.setReuse(true);
      http.setTimeout(2000);
      if (endpoint.startsWith("https://")) {
        secureClient.setInsecure();
        began = http.begin(secureClient, endpoint);
      } else {
        began = http.begin(plainClient, endpoint);
      }
      connectedEndpoint = began ? endpoint : "";
    }
    if (began) {
      http.addHeader("Content-Type", "application/json");
      int code = http.POST(payload);
      if (code == 200) {
        String resp = http.getString();
        if (resp.indexOf("\"type\":\"tare\"") >= 0 && scale.wait_ready_timeout(500)) {
          scale.tare(10);
          prefs.putLong("tare_offset", scale.get_offset());
          prefs.putBool("has_tare", true);
          lastScaleSuccessMs = millis();
          currentWeightGrams = 0.0f;
          Serial.println("[Cloud] Executed remote TARE");
        } else if (resp.indexOf("\"type\":\"calibrate\"") >= 0 && scale.wait_ready_timeout(500)) {
          int gIdx = resp.indexOf("\"grams\":");
          if (gIdx >= 0) {
            float knownGrams = resp.substring(gIdx + 8).toFloat();
            if (knownGrams > 0.0f) {
              double netRaw = scale.get_value(10);
              float newFactor = (float)(netRaw / (double)knownGrams);
              if (fabs(newFactor) >= 5.0f) {
                calibrationFactor = newFactor;
                scale.set_scale(calibrationFactor);
                prefs.putFloat("cal_factor", calibrationFactor);
                currentWeightGrams = scale.get_units(5);
                Serial.printf("[Cloud] Executed remote CALIBRATE (%.1f g -> factor %.2f)\n", knownGrams, calibrationFactor);
              } else {
                Serial.println("[Cloud] Ignored invalid calibration (factor < 5.0)");
              }
            }
          }
        }
      } else {
        if (code <= 0 || code >= 400) Serial.printf("[Cloud] POST %s -> %d\n", endpoint.c_str(), code);
        if (code > 0) http.getString();  // drain the body so the connection can be reused
      }
      if (code <= 0) {
        // Connection dropped: start fresh on the next push.
        http.end();
        connectedEndpoint = "";
      }
    }
  }

  checkSerialCommands();
  checkBootButtonWifiReset();
}
