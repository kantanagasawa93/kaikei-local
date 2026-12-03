// 検証用: アプリと同じ WebKit (WKWebView) で、画面に窓を出さずにページを動かす。
//
// Tauri の窓は、ほかの窓に隠れていると描画もタイマーも止まり、スクリーンショットも操作もできない。
// ブラウザのプレビュー (Chromium) では動かせるが、アプリが実際に使うのは WebKit で、入力欄の見た目や
// 表の幅の決まり方が違う。このスクリプトは WKWebView を画面の外に置いたまま、読み込み・JavaScript の
// 実行・スクリーンショットを順に行う。利用者の画面には何も出ず、前面のアプリも変わらない。
//
// 使い方 (scripts/preview-db-server.mjs を起動しておく):
//   swift scripts/webkit-drive.swift <plan.json>
//
// plan.json: { "width": 1024, "height": 700, "timeout": 240, "steps": [ … ] }
//   { "nav": "http://127.0.0.1:4174/review/" }             読み込みが終わるまで待つ
//   { "wait": 2 }                                            秒
//   { "js": "return document.title", "label": "title" }     関数の中身として実行 (await 可)。結果を出力する
//   { "shot": "/abs/path.png" }                              いまの画面を PNG に保存 (Retina では 2 倍の大きさ)
//   { "resize": [1280, 840] }
//
// 出力は 1 行 1 JSON:
//   {"label": …, "result": …} / {"label": …, "jsError": …} / {"shot": …} / {"navError": …}
//   {"console": "error: …"}  ページで起きた例外・拒否された Promise・console.error
//
// 全ページをまとめて確かめる時は scripts/webkit-check.mjs を使う。
//
// 注意:
//   - クリックや入力は JavaScript から行う (el.click() / 値を入れて input イベント)。OS のキー入力は送らない
//   - 実データのコピーを開いた画面のスクリーンショットを、リポジトリや外部に出さない
//   - 隠れた窓でも描画を止めないために、WebKit の非公開 API を 1 つ使っている (無ければ何もしない)。
//     このファイルは検証用で、アプリには入らない
import Cocoa
import WebKit

struct Step: Decodable {
  var nav: String?
  var wait: Double?
  var js: String?
  var label: String?
  var shot: String?
  var resize: [Int]?
}

struct Plan: Decodable {
  var width: Int
  var height: Int
  var timeout: Double?
  var steps: [Step]
}

func emit(_ obj: [String: Any]) {
  let safe = JSONSerialization.isValidJSONObject(obj) ? obj : ["text": String(describing: obj)]
  if let data = try? JSONSerialization.data(withJSONObject: safe, options: [.sortedKeys, .withoutEscapingSlashes]),
    let line = String(data: data, encoding: .utf8)
  {
    print(line)
    fflush(stdout)
  }
}

/// ページの中で起きたエラーを拾って、このプロセスへ送る
let HOOK = """
(function () {
  var post = function (kind, msg) {
    try { window.webkit.messageHandlers.wk.postMessage(kind + ': ' + msg); } catch (e) {}
  };
  window.addEventListener('error', function (e) {
    post('error', (e.message || '') + ' @' + (e.filename || '') + ':' + (e.lineno || ''));
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    post('unhandledrejection', String((r && (r.stack || r.message)) || r));
  });
  var ce = console.error;
  console.error = function () {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) {
      var a = arguments[i];
      try { parts.push(typeof a === 'string' ? a : ((a && a.stack) || JSON.stringify(a))); } catch (e) { parts.push(String(a)); }
    }
    post('console.error', parts.join(' '));
    return ce.apply(console, arguments);
  };
})();
"""

final class Driver: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
  let webView: WKWebView
  let window: NSWindow
  var steps: [Step]
  var navDone: (() -> Void)?

  init(plan: Plan) {
    let config = WKWebViewConfiguration()
    let controller = WKUserContentController()
    config.userContentController = controller
    // 保存領域は使い捨て (利用者の Safari やアプリのデータには触れない)
    config.websiteDataStore = .nonPersistent()
    webView = WKWebView(
      frame: NSRect(x: 0, y: 0, width: plan.width, height: plan.height), configuration: config)
    // どのディスプレイにも掛からない位置に置く
    window = NSWindow(
      contentRect: NSRect(x: -20000, y: -20000, width: plan.width, height: plan.height),
      styleMask: [.borderless], backing: .buffered, defer: false)
    steps = plan.steps
    super.init()
    controller.add(self, name: "wk")
    controller.addUserScript(WKUserScript(source: HOOK, injectionTime: .atDocumentStart, forMainFrameOnly: false))
    webView.navigationDelegate = self
    window.contentView = webView
    window.ignoresMouseEvents = true
    // 隠れた窓でも描画・タイマーを止めない
    let sel = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
    if webView.responds(to: sel), let m = class_getInstanceMethod(WKWebView.self, sel) {
      typealias Fn = @convention(c) (AnyObject, Selector, Bool) -> Void
      unsafeBitCast(method_getImplementation(m), to: Fn.self)(webView, sel, false)
    }
    window.orderFrontRegardless()
  }

  func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
    emit(["console": "\(m.body)"])
  }

  private func finishNavigation() {
    let cb = navDone
    navDone = nil
    cb?()
  }

  func webView(_ w: WKWebView, didFinish n: WKNavigation!) {
    finishNavigation()
  }

  func webView(_ w: WKWebView, didFail n: WKNavigation!, withError error: Error) {
    emit(["navError": error.localizedDescription])
    finishNavigation()
  }

  func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError error: Error) {
    emit(["navError": error.localizedDescription])
    finishNavigation()
  }

  func next() {
    guard !steps.isEmpty else {
      exit(0)
    }
    let s = steps.removeFirst()
    if let u = s.nav {
      guard let url = URL(string: u) else {
        emit(["navError": "URL を読めません: \(u)"])
        next()
        return
      }
      navDone = { [unowned self] in self.next() }
      webView.load(URLRequest(url: url))
      return
    }
    if let w = s.wait {
      DispatchQueue.main.asyncAfter(deadline: .now() + w) { [unowned self] in self.next() }
      return
    }
    if let r = s.resize, r.count == 2 {
      window.setContentSize(NSSize(width: r[0], height: r[1]))
      webView.frame = NSRect(x: 0, y: 0, width: r[0], height: r[1])
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [unowned self] in self.next() }
      return
    }
    if let js = s.js {
      let label = s.label ?? "js"
      webView.callAsyncJavaScript(js, arguments: [:], in: nil, in: .page) { [unowned self] result in
        switch result {
        case .success(let value):
          emit(["label": label, "result": value])
        case .failure(let error):
          emit(["label": label, "jsError": "\(error)"])
        }
        self.next()
      }
      return
    }
    if let path = s.shot {
      webView.takeSnapshot(with: WKSnapshotConfiguration()) { [unowned self] image, error in
        if let image = image, let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
          let png = rep.representation(using: .png, properties: [:])
        {
          do {
            try png.write(to: URL(fileURLWithPath: path))
            emit(["shot": path, "size": [rep.pixelsWide, rep.pixelsHigh]])
          } catch {
            emit(["shotError": "\(error)"])
          }
        } else {
          emit(["shotError": error.map { "\($0)" } ?? "画像を作れませんでした"])
        }
        self.next()
      }
      return
    }
    next()
  }
}

guard CommandLine.arguments.count >= 2,
  let data = FileManager.default.contents(atPath: CommandLine.arguments[1]),
  let plan = try? JSONDecoder().decode(Plan.self, from: data)
else {
  FileHandle.standardError.write("usage: swift scripts/webkit-drive.swift <plan.json>\n".data(using: .utf8)!)
  exit(2)
}

let app = NSApplication.shared
// Dock に出さない・前面に出ない
app.setActivationPolicy(.accessory)
let driver = Driver(plan: plan)
// 何かが止まった時に、プロセスが残り続けないようにする
DispatchQueue.main.asyncAfter(deadline: .now() + (plan.timeout ?? 240)) {
  emit(["timeout": true])
  exit(3)
}
DispatchQueue.main.async { driver.next() }
app.run()
