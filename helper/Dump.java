import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Bundle;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.util.Base64;
import android.util.Log;
import android.view.MotionEvent;
import android.view.MotionEvent.PointerCoords;
import android.view.MotionEvent.PointerProperties;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.lang.reflect.InvocationTargetException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

// No waitForIdle: animations must not block hierarchy inspection.
public class Dump {
  static final String SOCKET = "adrive";
  // Bump with any change to the request or reply lines; adrive.mjs sends the same number.
  static final int PROTOCOL = 4;
  // adrive.mjs finds this string in the dex to refuse a stale build.
  static final String PROTOCOL_MARK = "adrive-protocol-" + PROTOCOL;
  static HandlerThread thread;
  static UiAutomation ua;
  static boolean connected;
  static long lastRequest;
  // Whether this request already reached the app, so the CLI knows if a retry would act twice.
  static boolean delivered;
  // Counts accessibility events, so a wait can tell whether the screen changed since its last read.
  static final Object events = new Object();
  static long eventCount;

  public static void main(String[] args) {
    List<String> flags = Arrays.asList(args);
    int status = 0;
    try {
      // Android 17's accessibility client builds a Handler on the main looper.
      if (Looper.getMainLooper() == null) Looper.prepareMainLooper();
      if (flags.contains("--serve")) {
        serve(args[1], Long.parseLong(args[2]) * 1000);
      } else if (flags.contains("--gesture")) {
        connect();
        JSONArray paths = new JSONArray(new String(Base64.decode(args[1], Base64.DEFAULT), "UTF-8"));
        try {
          gesture(paths);
          System.out.println(new JSONObject().put("ok", true));
        } catch (Refused e) {
          System.out.println(new JSONObject().put("ok", false));
        } catch (IllegalArgumentException | Partial e) {
          System.out.println(new JSONObject().put("error", e.getMessage()));
        }
      } else if (flags.contains("--set-text")) {
        connect();
        String text = args[1].equals("-") ? "" : new String(Base64.decode(args[1], Base64.DEFAULT), "UTF-8");
        try {
          System.out.println(setText(text, flags.contains("--append")));
        } catch (IllegalArgumentException e) {
          System.out.println(new JSONObject().put("error", e.getMessage()));
        }
      } else {
        connect();
        System.out.println(snapshot(flags.contains("--all"), flags.contains("--windows")));
      }
    } catch (Throwable e) {
      System.err.println("adrive helper failed (Android " + android.os.Build.VERSION.RELEASE
          + "): " + cause(e) + ". Check device compatibility and that no other UI automation session is active.");
      status = 2;
    } finally {
      disconnect();
    }
    // app_process can retain Binder threads after the handler thread has stopped.
    System.exit(status);
  }

  static Throwable cause(Throwable e) {
    while (e instanceof InvocationTargetException && e.getCause() != null) e = e.getCause();
    return e;
  }

  static void connect() throws Exception {
    thread = new HandlerThread("adrive");
    thread.start();
    // Hidden shell entry point, isolated here. Unlike the legacy wrapper's connect(),
    // connect(flags) preserves TalkBack and other running accessibility services.
    Class<?> connection = Class.forName("android.app.IUiAutomationConnection");
    Object binder = Class.forName("android.app.UiAutomationConnection").getConstructor().newInstance();
    ua = (UiAutomation) UiAutomation.class.getConstructor(Looper.class, connection)
        .newInstance(thread.getLooper(), binder);
    UiAutomation.class.getMethod("connect", int.class).invoke(ua,
        UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
    connected = true;
    ua.setOnAccessibilityEventListener(event -> {
      synchronized (events) { eventCount++; events.notifyAll(); }
    });
  }

  static synchronized void disconnect() {
    try {
      if (connected) UiAutomation.class.getMethod("disconnect").invoke(ua);
    } catch (Throwable ignored) {
    } finally {
      connected = false;
      if (thread != null) thread.quitSafely();
    }
  }

  // One JSON request line and one JSON reply line per connection.
  static void serve(String hash, long idleMs) throws Exception {
    LocalServerSocket server = bind();
    connect();
    lastRequest = SystemClock.elapsedRealtime();
    Thread watchdog = new Thread(() -> {
      while (true) {
        SystemClock.sleep(500);
        synchronized (Dump.class) {
          if (SystemClock.elapsedRealtime() - lastRequest < idleMs) continue;
          // A live session blocks other automation tools, so it must not outlive its use.
          disconnect();
          System.exit(0);
        }
      }
    });
    watchdog.setDaemon(true);
    watchdog.start();
    while (true) {
      LocalSocket client = server.accept();
      try {
        // adbd forwards as shell; apps on the device must not read the tree through this socket.
        int uid = client.getPeerCredentials().getUid();
        if (uid != 0 && uid != 2000) continue;
        String line = new BufferedReader(new InputStreamReader(client.getInputStream(), "UTF-8")).readLine();
        if (line == null) continue;
        JSONObject request = new JSONObject(line);
        String cmd = request.optString("cmd", "dump");
        String reply;
        boolean exit = false;
        synchronized (Dump.class) {
          if (cmd.equals("stop")) {
            disconnect();
            reply = new JSONObject().put("ok", true).toString();
            exit = true;
          } else if (cmd.equals("status")) {
            reply = new JSONObject().put("ok", true).put("pid", android.os.Process.myPid())
                .put("idleSeconds", idleMs / 1000).toString();
          } else if (!hash.equals(request.optString("hash")) || request.optInt("protocol") != PROTOCOL) {
            disconnect();
            reply = new JSONObject().put("error", "stale").toString();
            exit = true;
          } else if (cmd.equals("change")) {
            // The idle watchdog must not stop the helper while a wait is pending.
            lastRequest = Math.max(lastRequest, SystemClock.elapsedRealtime() + request.optLong("timeoutMs"));
            reply = null;
          } else {
            // Past this line the CLI must not resend: the input may already have happened.
            if (cmd.equals("tap") || cmd.equals("swipe") || cmd.equals("gesture") || cmd.equals("key") || cmd.equals("text")) write(client, new JSONObject().put("accepted", true).toString());
            delivered = cmd.equals("text");
            try {
              if (cmd.equals("dump")) reply = snapshot(request.optBoolean("all"), request.optBoolean("windows"));
              else reply = input(cmd, request);
              lastRequest = SystemClock.elapsedRealtime();
            } catch (IllegalArgumentException | Partial e) {
              reply = new JSONObject().put("error", e.getMessage()).toString();
            } catch (Refused e) {
              reply = new JSONObject().put("ok", false).toString();
            } catch (Throwable e) {
              // The connection may be dead; a fresh helper reconnects instead of failing forever.
              Log.e("adrive", cmd + " failed", e);
              disconnect();
              reply = new JSONObject().put("error", String.valueOf(cause(e))).put("restart", true).put("delivered", delivered).toString();
              exit = true;
            }
          }
        }
        if (reply == null) {
          // A pending wait must not block the action that would end it.
          LocalSocket waiter = client;
          client = null;
          new Thread(() -> answerChange(waiter, request)).start();
          continue;
        }
        write(client, reply);
        if (exit) return;
      } catch (IOException | org.json.JSONException ignored) {
      } finally {
        if (client != null) client.close();
      }
    }
  }

  static void answerChange(LocalSocket client, JSONObject request) {
    try {
      write(client, new JSONObject().put("seq", awaitChange(request.optLong("seq"), request.optLong("timeoutMs"))).toString());
    } catch (Exception ignored) {
    } finally {
      synchronized (Dump.class) { lastRequest = Math.max(lastRequest, SystemClock.elapsedRealtime()); }
      try { client.close(); } catch (IOException ignored) {}
    }
  }

  static void write(LocalSocket client, String reply) throws IOException {
    OutputStream out = client.getOutputStream();
    out.write((reply + "\n").getBytes("UTF-8"));
    out.flush();
  }

  // Any other count, including one from a previous helper, means the screen may have changed.
  static long awaitChange(long seq, long timeoutMs) throws InterruptedException {
    long end = SystemClock.uptimeMillis() + timeoutMs;
    synchronized (events) {
      for (long left; eventCount == seq && (left = end - SystemClock.uptimeMillis()) > 0; ) events.wait(left);
      return eventCount;
    }
  }

  static String input(String cmd, JSONObject r) throws Exception {
    switch (cmd) {
      case "tap": swipe(r.getInt("x"), r.getInt("y"), r.getInt("x"), r.getInt("y"), 0); break;
      case "swipe": swipe(r.getInt("x1"), r.getInt("y1"), r.getInt("x2"), r.getInt("y2"), r.getLong("ms")); break;
      case "gesture": gesture(r.getJSONArray("pointers")); break;
      case "key": {
        String name = r.getString("key");
        int code = name.matches("\\d+") ? Integer.parseInt(name) : KeyEvent.keyCodeFromString(name);
        if (code <= 0) throw new IllegalArgumentException("unknown key " + name);
        long t = SystemClock.uptimeMillis();
        inject(new KeyEvent(t, t, KeyEvent.ACTION_DOWN, code, 0, 0, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD));
        try {
          inject(new KeyEvent(t, SystemClock.uptimeMillis(), KeyEvent.ACTION_UP, code, 0, 0, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD));
        } catch (Refused e) { throw new Partial(); }
        break;
      }
      case "text": return setText(r.getString("text"), r.optBoolean("append"));
      default: throw new IllegalArgumentException("unknown command " + cmd);
    }
    return new JSONObject().put("ok", true).toString();
  }

  // SET_TEXT needs no IME, so any Unicode works.
  static String setText(String text, boolean append) throws Exception {
    AccessibilityNodeInfo field = null;
    // A freshly connected helper can see no root or focus for a moment.
    for (int i = 0; field == null && i < 20; i++) {
      if (i > 0) Thread.sleep(100);
      clearCache();
      AccessibilityNodeInfo root = ua.getRootInActiveWindow();
      if (root == null) continue;
      field = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
      if (field != null && !field.isEditable()) { field.recycle(); field = null; }
      if (field == null) field = focusedEditable(root);
      root.recycle();
    }
    if (field == null) throw new IllegalArgumentException("no focused text field; tap one first");
    try {
      if (!field.isEditable()) throw new IllegalArgumentException("no focused text field; tap one first");
      if (append && field.isPassword()) throw new IllegalArgumentException("--append can't read a password field; type the whole password");
      String value = (append && !field.isShowingHintText() ? str(field.getText()) : "") + text;
      Bundle set = new Bundle();
      set.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value);
      if (!field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, set)) throw new IllegalArgumentException("the field refused the text; try type --keys");
      Bundle end = new Bundle();
      end.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, value.length());
      end.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, value.length());
      field.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, end);
      // Compose, React Native and Flutter apply the text a frame or more later.
      for (long until = SystemClock.uptimeMillis() + 1000; ; Thread.sleep(50)) {
        field.refresh();
        if (field.isPassword() || (field.isShowingHintText() ? "" : str(field.getText())).equals(value) || SystemClock.uptimeMillis() > until) break;
      }
      return new JSONObject().put("ok", true).put("value", value).put("password", field.isPassword())
          .put("text", field.isShowingHintText() ? "" : str(field.getText())).toString();
    } finally { field.recycle(); }
  }

  // In Compose, findFocus returns the host view, not the focused field.
  static AccessibilityNodeInfo focusedEditable(AccessibilityNodeInfo node) {
    for (int i = 0; i < node.getChildCount(); i++) {
      AccessibilityNodeInfo child = node.getChild(i);
      if (child == null) continue;
      if (child.isEditable() && child.isFocused()) return child;
      AccessibilityNodeInfo found = focusedEditable(child);
      child.recycle();
      if (found != null) return found;
    }
    return null;
  }

  // Moves every 10 ms, like `input swipe`; a zero duration is a tap.
  static void swipe(int x1, int y1, int x2, int y2, long ms) throws Exception {
    long down = SystemClock.uptimeMillis();
    touch(MotionEvent.ACTION_DOWN, down, down, x1, y1);
    try {
      for (long t = 10; t < ms; t += 10) {
        SystemClock.sleep(Math.max(0, down + t - SystemClock.uptimeMillis()));
        touch(MotionEvent.ACTION_MOVE, down, SystemClock.uptimeMillis(), x1 + (x2 - x1) * t / ms, y1 + (y2 - y1) * t / ms);
      }
      SystemClock.sleep(Math.max(0, down + ms - SystemClock.uptimeMillis()));
      touch(MotionEvent.ACTION_UP, down, SystemClock.uptimeMillis(), x2, y2);
    } catch (Refused e) {
      try { touch(MotionEvent.ACTION_CANCEL, down, SystemClock.uptimeMillis(), x2, y2); } catch (Refused ignored) {}
      throw new Partial();
    }
  }

  // Each path is one finger's [ms, x, y] keyframes: down at the first, up at the last, moving between them every 10 ms.
  static void gesture(JSONArray paths) throws Exception {
    int n = paths.length();
    if (n < 1 || n > 10) throw new IllegalArgumentException("a gesture needs 1 to 10 pointers");
    double[][][] keys = new double[n][][];
    long total = 0;
    for (int i = 0; i < n; i++) {
      JSONArray path = paths.getJSONArray(i);
      if (path.length() < 2) throw new IllegalArgumentException("a pointer needs at least 2 keyframes");
      keys[i] = new double[path.length()][];
      for (int k = 0; k < path.length(); k++) {
        JSONArray f = path.getJSONArray(k);
        keys[i][k] = new double[] {f.getDouble(0), f.getDouble(1), f.getDouble(2)};
        if (k > 0 && keys[i][k][0] < keys[i][k - 1][0]) throw new IllegalArgumentException("keyframe times must not go back");
      }
      total = Math.max(total, (long) keys[i][keys[i].length - 1][0]);
    }
    List<Integer> active = new ArrayList<>();
    boolean[] done = new boolean[n];
    long down = SystemClock.uptimeMillis();
    try {
      for (long t = 0; ; t = Math.min(total, t + 10)) {
        SystemClock.sleep(Math.max(0, down + t - SystemClock.uptimeMillis()));
        for (int i = 0; i < n; i++) {
          if (done[i] || active.contains(i) || keys[i][0][0] > t) continue;
          int at = 0;
          while (at < active.size() && active.get(at) < i) at++;
          active.add(at, i);
          // Refused on the first DOWN, nothing reached the app and the CLI may report it plainly.
          pointers(active.size() == 1 ? MotionEvent.ACTION_DOWN : MotionEvent.ACTION_POINTER_DOWN | at << MotionEvent.ACTION_POINTER_INDEX_SHIFT, down, active, keys, t);
        }
        if (!active.isEmpty()) pointers(MotionEvent.ACTION_MOVE, down, active, keys, t);
        for (int at = active.size() - 1; at >= 0; at--) {
          int i = active.get(at);
          if (keys[i][keys[i].length - 1][0] > t) continue;
          pointers(active.size() == 1 ? MotionEvent.ACTION_UP : MotionEvent.ACTION_POINTER_UP | at << MotionEvent.ACTION_POINTER_INDEX_SHIFT, down, active, keys, t);
          active.remove(at);
          done[i] = true;
        }
        if (t >= total) break;
      }
    } catch (Refused e) {
      if (!delivered) throw e;
      if (!active.isEmpty()) try { pointers(MotionEvent.ACTION_CANCEL, down, active, keys, total); } catch (Refused ignored) {}
      throw new Partial();
    }
  }

  static void pointers(int action, long down, List<Integer> active, double[][][] keys, long t) {
    int c = active.size();
    PointerProperties[] props = new PointerProperties[c];
    PointerCoords[] coords = new PointerCoords[c];
    for (int k = 0; k < c; k++) {
      double[][] path = keys[active.get(k)];
      int seg = 1;
      while (seg < path.length - 1 && path[seg][0] < t) seg++;
      double span = path[seg][0] - path[seg - 1][0];
      double f = span <= 0 ? 1 : Math.max(0, Math.min(1, (t - path[seg - 1][0]) / span));
      props[k] = new PointerProperties();
      props[k].id = active.get(k);
      props[k].toolType = MotionEvent.TOOL_TYPE_FINGER;
      coords[k] = new PointerCoords();
      coords[k].x = (float) (path[seg - 1][1] + (path[seg][1] - path[seg - 1][1]) * f);
      coords[k].y = (float) (path[seg - 1][2] + (path[seg][2] - path[seg - 1][2]) * f);
      coords[k].pressure = 1;
      coords[k].size = 1;
    }
    MotionEvent e = MotionEvent.obtain(down, down + t, action, c, props, coords, 0, 0, 1, 1, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0);
    try { inject(e); } finally { e.recycle(); }
  }

  static void touch(int action, long down, long time, float x, float y) {
    MotionEvent e = MotionEvent.obtain(down, time, action, x, y, 0);
    e.setSource(InputDevice.SOURCE_TOUCHSCREEN);
    try { inject(e); } finally { e.recycle(); }
  }

  // Android refused the event; the connection is fine and the CLI falls back to `input`.
  static class Refused extends RuntimeException {}

  // Refused after DOWN was delivered: replaying it through `input` would act twice.
  static class Partial extends RuntimeException {
    Partial() { super("Android refused the gesture after it started; it was cancelled"); }
  }

  static void inject(android.view.InputEvent e) {
    if (!ua.injectInputEvent(e, true)) throw new Refused();
    delivered = true;
  }

  // A replaced helper can still hold the name for a moment while it exits.
  static LocalServerSocket bind() throws Exception {
    for (int i = 0; ; i++) {
      try {
        return new LocalServerSocket(SOCKET);
      } catch (IOException e) {
        if (i == 20) throw e;
        Thread.sleep(100);
      }
    }
  }

  static String snapshot(boolean all, boolean windows) throws Exception {
    long seq;
    synchronized (events) { seq = eventCount; }
    clearCache();
    AccessibilityServiceInfo info = ua.getServiceInfo();
    info.flags |= AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
        | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS;
    if (windows) info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
    else info.flags &= ~AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
    ua.setServiceInfo(info);
    JSONArray result = new JSONArray();
    for (int i = 0; i < 30 && result.length() == 0; i++) {
      if (windows) {
        // Android returns interactive windows in descending Z-order.
        for (AccessibilityWindowInfo window : ua.getWindows()) {
          try {
            AccessibilityNodeInfo root = window.getRoot();
            if (root != null) result.put(window(root, all, window.getId(), window.getType(), window.getLayer()));
          } finally { window.recycle(); }
        }
      } else {
        AccessibilityNodeInfo root = ua.getRootInActiveWindow();
        if (root == null && i >= 5) root = focusedAppRoot(info);
        if (root != null) result.put(window(root, all, root.getWindowId(), -1, 0));
      }
      if (result.length() == 0) Thread.sleep(100);
    }
    // No window yet (launch, keyguard) is a state to wait through, not a failure.
    return new JSONObject().put("version", 1).put("windows", result).put("seq", seq).toString();
  }

  // A connection made just before a window appears can miss which window is active, for good.
  static AccessibilityNodeInfo focusedAppRoot(AccessibilityServiceInfo info) {
    info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
    ua.setServiceInfo(info);
    AccessibilityNodeInfo found = null;
    for (AccessibilityWindowInfo window : ua.getWindows()) {
      if (found == null && window.getType() == AccessibilityWindowInfo.TYPE_APPLICATION && (window.isFocused() || window.isActive())) found = window.getRoot();
      window.recycle();
    }
    info.flags &= ~AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
    ua.setServiceInfo(info);
    return found;
  }

  // A long-lived connection caches nodes; a snapshot must reflect the screen as it is now.
  static void clearCache() {
    try {
      UiAutomation.class.getMethod("clearCache").invoke(ua);
      return;
    } catch (Throwable ignored) {
    }
    try {
      Class<?> client = Class.forName("android.view.accessibility.AccessibilityInteractionClient");
      client.getMethod("clearCache").invoke(client.getMethod("getInstance").invoke(null));
    } catch (Throwable ignored) {
    }
  }

  static JSONObject window(AccessibilityNodeInfo root, boolean all, int id, int type, int layer) throws Exception {
    String pkg = str(root.getPackageName());
    JSONArray nodes = new JSONArray();
    walk(root, all, nodes);
    return new JSONObject().put("id", id).put("type", type).put("layer", layer)
        .put("package", pkg).put("nodes", nodes);
  }

  static void walk(AccessibilityNodeInfo node, boolean all, JSONArray out) throws Exception {
    if (node == null) return;
    try {
      String text = str(node.getText());
      // Views report an empty field's hint as its text; Flutter only sets hintText.
      if (text.isEmpty() && node.isEditable()) text = str(node.getHintText());
      String desc = str(node.getContentDescription());
      String id = str(node.getViewIdResourceName());
      boolean actionable = node.isClickable() || node.isLongClickable() || node.isScrollable()
          || node.isCheckable() || node.isEditable();
      if (node.isVisibleToUser() && (all || actionable || !text.isEmpty() || !desc.isEmpty() || !id.isEmpty())) {
        Rect r = new Rect();
        node.getBoundsInScreen(r);
        out.put(new JSONObject().put("class", str(node.getClassName()))
            .put("text", text).put("desc", desc).put("id", id)
            .put("clickable", node.isClickable()).put("longClickable", node.isLongClickable())
            .put("scrollable", node.isScrollable()).put("editable", node.isEditable())
            .put("checkable", node.isCheckable()).put("checked", node.isChecked())
            .put("selected", node.isSelected()).put("enabled", node.isEnabled())
            .put("x", r.centerX()).put("y", r.centerY())
            .put("left", r.left).put("top", r.top).put("right", r.right).put("bottom", r.bottom));
      }
      // A container can be invisible while exposing visible descendants.
      for (int i = 0; i < node.getChildCount(); i++) walk(node.getChild(i), all, out);
    } finally { node.recycle(); }
  }

  static String str(CharSequence s) { return s == null ? "" : s.toString(); }
}
