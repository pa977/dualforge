"""Run against an isolated backend on port 4317 and Vite on port 5173."""
import json
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto("http://127.0.0.1:5173")
    expect(page.get_by_text("Backend connected", exact=True).first).to_be_visible(timeout=60000)
    for name in ["Projects", "Agents", "Multi-Agent", "Activity", "Settings"]:
        page.locator(".primary-nav button").filter(has_text=name).click()
        expect(page.get_by_role("heading", name=name, exact=True)).to_be_visible()
    page.get_by_role("button", name="Projects", exact=True).click()
    project = tempfile.mkdtemp(prefix="dualforge-ui-project-")
    page.get_by_label("Project directory", exact=True).fill(project)
    name = Path(project).name
    page.locator("#project-name").fill(name)
    page.get_by_role("button", name="Add project", exact=True).click()
    page.locator(".project-row").filter(has_text=name).get_by_role("button", name="Select", exact=True).click(timeout=60000)
    expect(page.get_by_text("Active project updated", exact=True)).to_be_visible(timeout=60000)
    page.get_by_role("button", name="Dashboard", exact=True).click()
    page.get_by_label("New task", exact=True).fill(name)
    page.get_by_role("button", name="Create task", exact=True).click()
    selector = page.get_by_label(f"Update status for {name}", exact=True)
    selector.select_option("in_progress", timeout=60000)
    expect(selector).to_have_value("in_progress", timeout=60000)
    expect(selector).to_be_enabled()
    selector.select_option("completed")
    expect(selector).to_be_disabled(timeout=60000)
    page.get_by_role("button", name="Watch files", exact=True).click()
    expect(page.get_by_text("Filesystem monitoring started for the active project", exact=True)).to_be_visible(timeout=60000)
    Path(project, "proof.txt").write_text("event")
    page.locator(".primary-nav button").filter(has_text="Activity").click()
    expect(page.get_by_text("File created · proof.txt", exact=True)).to_be_visible(timeout=15000)
    page.get_by_role("button", name="Projects", exact=True).click()
    page.get_by_label(f"Remove {name} from DualForge", exact=True).last.click()
    expect(page.get_by_label(f"Remove {name} from DualForge", exact=True)).to_have_count(0, timeout=60000)
    assert Path(project, "proof.txt").read_text() == "event"
    print(json.dumps({"navigation": True, "projectAddSelectRemove": True, "taskTransitions": True, "fileEventUI": True, "filesPreserved": True, "pageErrors": errors}))
    assert not errors
    browser.close()
