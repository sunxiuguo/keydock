"""Run the sandbox instance-field regression in desktop and mobile Chromium.

After ``npm ci`` and ``npm run build``, use Python Playwright with its installed
Chromium (`python -m playwright install chromium` when needed):

    python tests/browser_sandbox_instance.py --dist dist

For an existing Chromium installation, pass ``--executable /path/to/chromium``.
Optional ``--screenshots /path/to/output`` saves synthetic workbench screenshots.
The test serves only local static assets and blocks all non-loopback requests.
"""

import argparse
import functools
import json
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from time import monotonic

from playwright.sync_api import sync_playwright

FAKE_INSTANCE = "00000000-0000-4000-8000-000000009999"


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def await_response(page, endpoint, status, predicate):
    deadline = monotonic() + 5
    code_box = page.locator(".kd-code-box").first
    while monotonic() < deadline:
        if code_box.count():
            header = code_box.locator(".kd-code-head").inner_text()
            if f"POST /v1/licenses/{endpoint}" in header and f"HTTP {status} " in header:
                body = json.loads(code_box.locator("pre").inner_text())
                if predicate(body):
                    return body
        page.wait_for_timeout(25)
    raise AssertionError(f"Expected {endpoint} HTTP {status} with the expected body")


def run_action(page, action, status, predicate):
    page.get_by_role("button", name=f"POST /{action}", exact=True).click()
    return await_response(page, action, status, predicate)


def assert_status_fits(page, label):
    bounds = page.locator('.kd-code-box').first.locator('.kd-badge').evaluate("""badge => {
        const b = badge.getBoundingClientRect();
        const head = badge.closest('.kd-code-head').getBoundingClientRect();
        const box = badge.closest('.kd-code-box').getBoundingClientRect();
        return { left: b.left, right: b.right, top: b.top, bottom: b.bottom,
                 minLeft: Math.max(head.left, box.left, 0),
                 maxRight: Math.min(head.right, box.right, document.documentElement.clientWidth),
                 minTop: Math.max(head.top, box.top), maxBottom: Math.min(head.bottom, box.bottom) };
    }""")
    epsilon = 0.5
    assert (bounds['left'] >= bounds['minLeft'] - epsilon and bounds['right'] <= bounds['maxRight'] + epsilon
            and bounds['top'] >= bounds['minTop'] - epsilon and bounds['bottom'] <= bounds['maxBottom'] + epsilon), f"Status badge clipped on {label}: {bounds}"
    print(f"{label} status badge right={bounds['right']:.1f}, visible boundary={bounds['maxRight']:.1f}")


def exercise(browser, origin, label, width, height, screenshots):
    context = browser.new_context(
        viewport={"width": width, "height": height},
        is_mobile=label == "mobile", has_touch=label == "mobile",
    )
    try:
        page = context.new_page()
        page.route("**/*", lambda route: route.continue_()
                   if route.request.url.startswith(origin + "/") else route.abort())
        page.goto(origin)
        page.get_by_role("button", name="Drop-in API Sandbox").click()
        field = page.locator("#kd-sandbox-inst-id")
        page.wait_for_function("Boolean(document.querySelector('#kd-sandbox-inst-id')?.value)")
        original = field.input_value()
        assert original != FAKE_INSTANCE

        def valid_instance(body, identifier):
            return body.get("valid") is True and (body.get("instance") or {}).get("id") == identifier

        baseline = run_action(page, "validate", 200, lambda b: valid_instance(b, original))
        baseline_usage = baseline["license_key"]["activation_usage"]
        field.fill(FAKE_INSTANCE)
        # The old implementation asynchronously restores the legitimate ID.
        # Verify both actual submitted operation responses and the input afterward.
        run_action(page, "validate", 404, lambda b: b.get("valid") is False and b.get("error") == "instance_id not found.")
        assert field.input_value() == FAKE_INSTANCE, "Bogus validate input was overwritten"
        run_action(page, "deactivate", 404, lambda b: b.get("deactivated") is False and b.get("error") == "instance_id not found.")
        assert field.input_value() == FAKE_INSTANCE, "Bogus deactivate input was overwritten"
        assert_status_fits(page, label + " 404")
        if screenshots:
            page.screenshot(path=str(screenshots / f"keydock-{label}-unknown-instance.png"), full_page=True)

        field.fill(original)
        valid = run_action(page, "validate", 200, lambda b: valid_instance(b, original))
        assert valid["license_key"]["activation_usage"] == baseline_usage
        field.fill("")
        blank = run_action(page, "validate", 200, lambda b: b.get("valid") is True and b.get("instance") is None)
        assert blank["license_key"]["activation_usage"] == baseline_usage
        assert field.input_value() == "", "Optional blank validate input was overwritten"
        run_action(page, "deactivate", 422, lambda b: b.get("deactivated") is False)
        assert field.input_value() == "", "Blank deactivate input was overwritten"
        assert_status_fits(page, label + " 422")

        # Intentionally switch to another key and back; a fresh initial default
        # may be chosen, but must not be carried from the previous license.
        page.get_by_role("button", name="At Seat Limit", exact=True).click()
        page.wait_for_function("prior => { const i = document.querySelector('#kd-sandbox-inst-id'); return i?.value && i.value !== prior; }", arg=original)
        assert field.input_value() != original
        field.fill(FAKE_INSTANCE)
        page.get_by_role("button", name="Active w/ Headroom", exact=True).click()
        page.wait_for_function("prior => document.querySelector('#kd-sandbox-inst-id')?.value === prior", arg=original)
        valid = run_action(page, "validate", 200, lambda b: valid_instance(b, original))
        assert valid["license_key"]["activation_usage"] == baseline_usage
        activated = run_action(page, "activate", 200, lambda b: b.get("activated") is True)
        assert activated["license_key"]["activation_usage"] == baseline_usage + 1
        new_id = activated["instance"]["id"]
        page.wait_for_function("expected => document.querySelector('#kd-sandbox-inst-id')?.value === expected", arg=new_id)
        deactivated = run_action(page, "deactivate", 200, lambda b: b.get("deactivated") is True)
        assert deactivated["license_key"]["activation_usage"] == baseline_usage
        assert field.input_value() == "", "Successfully removed selected instance was not cleared"
        field.fill(original)
        valid = run_action(page, "validate", 200, lambda b: valid_instance(b, original))
        assert valid["license_key"]["activation_usage"] == baseline_usage
        print(f"PASS {label}: unknown validate/deactivate 404; blank 200/422; preset change; activate/deactivate; original seat retained")
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, default=Path("dist"))
    parser.add_argument("--executable", type=Path)
    parser.add_argument("--screenshots", type=Path)
    args = parser.parse_args()
    if not (args.dist / "index.html").is_file():
        parser.error("--dist must contain a completed static build")
    if args.screenshots:
        args.screenshots.mkdir(parents=True, exist_ok=True)
    handler = functools.partial(QuietHandler, directory=str(args.dist.resolve()))
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        origin = f"http://127.0.0.1:{server.server_port}"
        try:
            with sync_playwright() as playwright:
                launch = {"headless": True}
                if args.executable:
                    launch["executable_path"] = str(args.executable.resolve())
                browser = playwright.chromium.launch(**launch)
                failures = []
                try:
                    for label, width, height in (("desktop", 1440, 900), ("mobile", 390, 844)):
                        try:
                            exercise(browser, origin, label, width, height, args.screenshots)
                        except Exception as error:
                            failures.append(label)
                            print(f"FAIL {label}: {type(error).__name__}: {error}")
                finally:
                    browser.close()
                if failures:
                    raise SystemExit(1)
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
