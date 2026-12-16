"""Offline Playwright checks for the standalone Coda view. Uses synthetic data only."""
import json
import os
import time
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

VIEW = Path(__file__).resolve().parents[3] / 'views/node-deck-nas/view'
NOW = int(time.time())


def node(name, count):
    gpus = [dict(index=i, name='GPU Series ' + str(count), power_w=45+i, limit_w=300,
                 temp_c=35+i, fan_pct=21, util_pct=12, mem_used_mib=1280, mem_total_mib=24576)
            for i in range(count)]
    history = [[NOW-10*i, 180+i%10, 39, 30, 15, 10, 1200] for i in reversed(range(90))]
    sample = dict(gpus=gpus, cpu_pct=10, cpu_temp_c=50, load1=2.1, disk_used_gib=80,
                  disk_total_gib=500, ram_total_mib=65536, ram_used_mib=4096, uptime_s=100000,
                  cooling=[dict(name='Pump', kind='pump', rpm=1200)] if count > 2 else [],
                  warnings=['<b>sample</b>'], sensors=[dict(name='CPU', temp_c=50)])
    return dict(id=name, expected=count, online=True, ts=NOW-2, sample=sample, history=history)


def asset(route):
    name = route.request.url.removeprefix('https://view.invalid/')
    if name not in ('index.html', 'style.css', 'app.js', 'model.mjs', 'logo.svg'):
        return route.abort()
    mime = {'js': 'text/javascript', 'mjs': 'text/javascript', 'css': 'text/css',
            'html': 'text/html', 'svg': 'image/svg+xml'}
    route.fulfill(path=VIEW / name, content_type=mime[name.split('.')[-1]])


def refresh(page, changes):
    page.evaluate(changes + ";document.dispatchEvent(new Event('visibilitychange'))")


def check_live_dialogs(page):
    dialog = page.get_by_role('dialog')
    page.locator('[data-action="fans"]').click()
    expect(dialog).to_contain_text('1200 RPM')
    refresh(page, "snap.nodes[0].sample.cooling[0].rpm=2400")
    expect(dialog).to_contain_text('2400 RPM')
    refresh(page, "window.disconnected=true")
    expect(dialog).to_contain_text('连接中断')
    expect(dialog).to_contain_text('已过期')
    expect(dialog).to_contain_text('2400 RPM')
    refresh(page, "window.disconnected=false; snap.nodes[0].sample.cooling[0].rpm=1800")
    expect(dialog).to_contain_text('1800 RPM')
    expect(dialog).not_to_contain_text('已过期')
    refresh(page, "snap.nodes[0].sample.cooling=[]")
    expect(dialog).to_contain_text('暂无散热采样')
    expect(dialog).not_to_contain_text('1800 RPM')
    page.locator('#close').click()

    refresh(page, "snap.nodes.forEach(n=>n.sample.warnings=[])")
    expect(page.locator('#alerts b')).to_have_count(0)
    page.locator('#alerts').click()
    expect(dialog).to_contain_text('当前没有硬件或采集告警')
    refresh(page, "snap.nodes[0].online=false")
    expect(dialog).to_contain_text('节点数据过期')
    expect(dialog).to_contain_text('cluster-a')
    refresh(page, "window.disconnected=true")
    expect(dialog).to_contain_text('连接中断')
    expect(dialog).to_contain_text('已过期')
    expect(dialog).not_to_contain_text('当前没有硬件或采集告警')
    refresh(page, "window.disconnected=false; snap.nodes[0].online=true")
    expect(dialog).to_contain_text('当前没有硬件或采集告警')
    expect(dialog).not_to_contain_text('已过期')
    page.locator('#close').click()


def check(browser, width):
    snapshot = dict(now=NOW, window=900, bucket=10, nodes=[node('cluster-a', 4), node('cluster-b', 2)],
                    climate=dict(configured=True, room_c=23.5, ac=dict(mode='off', target_c=23)))
    page = browser.new_page(viewport={'width': width, 'height': 780}, has_touch=width < 600)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.route('**/*', asset)
    page.add_init_script('window.snap=' + json.dumps(snapshot) + ''';
    window.fetch=async (url,options)=>{
      if(!url.startsWith('coda-view://service/panel/status?window=')||options.method!=='GET')throw Error('Bad request');
      if(window.disconnected)throw Error('Offline');
      return Response.json({...window.snap,window:Number(url.split('=')[1])});
    }''')
    page.goto('https://view.invalid/index.html')
    loc = page.locator
    expect(loc('button[data-gpu]')).to_have_count(6)
    expect(loc('nav,a[href^="#"],a[href^="http"],[data-action="ac"],[data-set]')).to_have_count(0)
    expect(loc('#room')).to_contain_text('23.5')
    expect(loc('#cooling')).to_contain_text('cluster-a')
    assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
    for selector in ('.bar', '.nodeHead', '.summary', '.gpuRow', '.stat', '#filters'):
        assert loc(selector).evaluate_all('(els)=>els.every(e=>e.scrollWidth<=e.clientWidth+1)'), selector
    dialog = page.get_by_role('dialog')
    for name, area, watts in [('cluster-a', '.nodeLabel .sub', '186.0'), ('cluster-b', '.summary', '91.0')]:
        target = loc(f'[data-card="{name}"] {area}')
        target.tap() if width < 600 else target.click()
        expect(dialog).to_have_accessible_name(name + ' · 节点详情')
        for text in ('CPU 负载', '内存使用', '持续运行', watts, '<b>sample</b>'):
            expect(dialog).to_contain_text(text)
        assert dialog.evaluate('e=>e.scrollWidth<=e.clientWidth+1 && e.offsetHeight<innerHeight')
        assert loc('#modalBody').evaluate('e=>e.scrollWidth<=e.clientWidth+1')
        loc('#close').click()
        expect(dialog).to_have_count(0)
    loc('[data-node="cluster-a"]').press('Enter')
    expect(dialog).to_have_accessible_name('cluster-a · 节点详情')
    page.evaluate("""window.snap.nodes[0].sample.cpu_pct=62;
                     document.dispatchEvent(new Event('visibilitychange'))""")
    expect(dialog).to_contain_text('62.0%')
    page.evaluate("window.disconnected=true;document.dispatchEvent(new Event('visibilitychange'))")
    expect(dialog).to_contain_text('已过期')
    page.evaluate("window.disconnected=false;document.dispatchEvent(new Event('visibilitychange'))")
    expect(dialog).to_contain_text('在线')
    page.keyboard.press('Escape')
    expect(loc('[data-node="cluster-a"]')).to_be_focused()
    loc('[data-host="cluster-a"][data-gpu="2"]').click()
    expect(dialog).to_have_accessible_name('cluster-a · GPU 2')
    expect(dialog).to_contain_text('可用显存')
    page.mouse.click(width-3, 100)
    expect(dialog).to_have_count(0)
    loc('[data-filter="cluster-b"]').click()
    expect(loc('button[data-gpu]')).to_have_count(2)
    loc('[data-win="604800"]').click()
    expect(loc('[data-win="604800"]')).to_have_attribute('aria-pressed', 'true')
    loc('[data-filter=""]').click()
    expect(loc('button[data-gpu]')).to_have_count(6)
    check_live_dialogs(page)
    page.evaluate("window.snap.nodes[1].sample=null;document.dispatchEvent(new Event('visibilitychange'))")
    expect(loc('[data-card="cluster-b"]')).to_contain_text('待上报')
    loc('[data-card="cluster-b"] .status').click()
    expect(dialog).to_contain_text('等待节点上报')
    assert not errors, errors
    page.close()
    print(width, 'OK')


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH'))
        for size in (1440, 1024, 768, 390, 360, 320):
            check(browser, size)
        browser.close()
