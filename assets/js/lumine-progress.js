/*
 * lumine-progress.js — 底部滚动条：荧 + 派蒙
 *
 * 荧的 X 位置 = 页面阅读进度（0 页首 → 1 页尾），她本身就是滚动条
 * （纵向滚动条已在 base.css 隐藏，位置指示由她顶班）：
 *   · 抓住她拖拽 → 直接卷动页面（pointer capture，拖出窗口也不丢）
 *   · 点进度线任意位置 → 跳到该进度，并可从落点继续拖
 *   · 她可聚焦（role=slider）：←/→ 微调、PageUp/Down 翻页、Home/End 到头
 *
 * 派蒙是小尾巴：目标点 = 荧的位置往回让半个身位，用二阶弹簧追赶
 * （先慢后快、带一点过冲）—— 滚动时慢半拍，停下后扑腾着追上来。
 *
 * JS 只写少量状态：荧的 --progress / data-dir（fwd/back）/ data-dragging，
 * 派蒙的 --paimon-x（像素）/ --paimon-flip（±1）。位置、航线、翻面、
 * 浮动全在 components.css 里算，JS 不碰布局属性。
 *
 * 刻意不做 rAF 批处理荧的部分：scroll 回调里只写一个 CSS 变量，开销比
 * rAF 的排程本身还小，还顺便免疫 rAF 不派发的环境（本机 IAB 实测）。
 * 派蒙的弹簧需要逐帧积分，有 GSAP 就挂 gsap.ticker（和 Lenis 同一条
 * rAF，不另开帧循环），没有就走 rAF；两者都不跑的环境里，每次 scroll
 * 事件也会推进一步（本机 IAB 连原生 scroll 都不派发，但真实滚轮输入
 * 会派发——实测能跟上）。
 */
(function () {
    "use strict";

    var widget = document.getElementById("lumine-progress");
    if (!widget) return;

    var rider = widget.querySelector(".lumine-progress__rider");
    var bar = widget.querySelector(".lumine-progress__bar");
    var paimon = widget.querySelector(".lumine-progress__paimon");
    var lastY = window.scrollY;

    /* ---- 动效偏好：跟 site.js 同一套读法，监听实时变化 ---- */
    var motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    var reduced = motionQuery.matches;
    try {
        motionQuery.addEventListener("change", function (e) {
            reduced = e.matches;
            if (reduced) sleepPaimon();
            update();
        });
    } catch (e) {
        /* 老浏览器没有 addEventListener，按只读一次处理 */
    }

    /* ---- progress ↔ 像素的映射 ----
       航线端点（--lane-start / --lane-end）定义在 CSS 里，JS 不再算一遍
       —— 两处迟早跑偏。这里同帧把 --progress 摆到 0 和 1 各量一次，
       用两次 rect.left 反解出整条映射，永远和 CSS calc 保持一致。
       代价是两次强制同步布局，但只在拖拽开始和窗口尺寸变化时执行。 */
    var laneL0 = 0;
    var laneSpan = 1;
    var riderW = 68;
    var paimonW = 52;
    var availP = 1; // 派蒙的可用航线宽度（她更小，比荧多出一截）

    function measureLane() {
        var prev = widget.style.getPropertyValue("--progress");
        widget.style.setProperty("--progress", "0");
        laneL0 = rider.getBoundingClientRect().left;
        widget.style.setProperty("--progress", "1");
        var l1 = rider.getBoundingClientRect().left;
        widget.style.setProperty("--progress", prev || "0");
        laneSpan = Math.max(1, l1 - laneL0);
        riderW = rider.getBoundingClientRect().width;
        paimonW = paimon ? paimon.getBoundingClientRect().width : 0;
        availP = laneSpan + Math.max(0, riderW - paimonW);
    }

    function maxScroll() {
        return document.documentElement.scrollHeight - window.innerHeight;
    }

    function currentProgress() {
        var max = maxScroll();
        return max > 0 ? window.scrollY / max : 0;
    }

    function scrollToProgress(p) {
        p = Math.min(1, Math.max(0, p));
        var y = p * maxScroll();
        // Lenis 在跑时必须走它的接口：直接写 window.scrollTo 会被它的
        // rAF 补间拉回它自己的目标位置（实测拖到一半被拽回去）。
        // immediate = 逐帧无动画、完全跟手；force 兜底各种锁定态。
        // lenis 不存在（reduced-motion / 脚本被拦）时退回原生滚动。
        var lenis = window.__ohtoLenis;
        if (lenis && typeof lenis.scrollTo === "function") {
            lenis.scrollTo(y, { immediate: true, force: true });
        } else {
            window.scrollTo(0, y);
        }
    }

    /* ======================================================================
       派蒙 —— 弹簧拖尾
       以进度(0~1)为单位的二阶系统：pVel += gap·k·dt，指数阻尼。
       略欠阻尼（0.82×临界值）让追上时带一点冲劲和微过冲。
       目标点滞后半个身位，悬停时她悬在荧身后 —— 方向跟着荧翻。
       ====================================================================== */
    var P_STIFF = 130; // 弹簧刚度（1/s²）
    var P_DAMP = 2 * Math.sqrt(P_STIFF) * 0.82;
    var TRAIL_PX = 40; // 悬停时落后荧的距离
    // 反转瞬间给弹簧的预充能系数与上限：让她"嗖"地绕到另一侧，
    // 而不是慢吞吞横穿。脉冲 ∝ 距离，微反转时自动趋近于零。
    var P_PULSE_K = 6;
    var P_PULSE_MAX = 1.0;
    var pPos = 0;
    var pVel = 0;
    var paimonFlip = 1;
    var lastDir = null;
    var paimonAttached = false;
    var rafLast = 0;

    function paimonTarget() {
        // 荧朝右飞（fwd）时派蒙落在她左边，回头时换到右边
        var trail = widget.getAttribute("data-dir") === "back" ? TRAIL_PX : -TRAIL_PX;
        return Math.min(1, Math.max(0, currentProgress() + trail / availP));
    }

    function writePaimon() {
        if (!paimon) return;
        var x = laneL0 + availP * pPos;
        paimon.style.setProperty("--paimon-x", x.toFixed(1) + "px");
        paimon.style.setProperty("--paimon-flip", String(paimonFlip));
    }

    function paimonTick(dtMs) {
        if (!paimon) return;
        var dt = Math.min(0.05, (dtMs || 16) / 1000);
        var target = paimonTarget();

        pVel += (target - pPos) * P_STIFF * dt;
        pVel *= Math.exp(-P_DAMP * dt);
        pPos += pVel * dt;
        pPos = Math.min(1, Math.max(0, pPos));
        writePaimon();

        // 追平且动能归零：休眠，不留常驻帧循环
        if (Math.abs(target - pPos) < 0.0004 && Math.abs(pVel) < 0.005) {
            sleepPaimon();
        }
    }

    function wakePaimon() {
        if (reduced || !paimon || paimonAttached) return;
        paimonAttached = true;
        if (window.gsap && window.gsap.ticker) {
            var onGsapTick = function (t, dMs) {
                if (!paimonAttached) {
                    window.gsap.ticker.remove(onGsapTick);
                    return;
                }
                paimonTick(dMs);
            };
            window.gsap.ticker.add(onGsapTick);
        } else {
            rafLast = 0;
            var onRaf = function (t) {
                if (!paimonAttached) return;
                if (rafLast) paimonTick(t - rafLast);
                rafLast = t;
                requestAnimationFrame(onRaf);
            };
            requestAnimationFrame(onRaf);
        }
    }

    function sleepPaimon() {
        paimonAttached = false;
        rafLast = 0;
    }

    function update() {
        var max = maxScroll();

        // 页面短到基本不可滚：整层退场（resize 后能恢复）
        if (max < 40) {
            widget.setAttribute("data-hidden", "");
            return;
        }
        widget.removeAttribute("data-hidden");

        var y = window.scrollY;
        var p = y / max;
        widget.style.setProperty("--progress", p.toFixed(4));
        rider.setAttribute("aria-valuenow", String(Math.round(p * 100)));

        // 方向。死区 2px：Lenis 收尾的亚像素抖动不该触发翻面
        if (y > lastY + 2) {
            widget.setAttribute("data-dir", "fwd");
        } else if (y < lastY - 2) {
            widget.setAttribute("data-dir", "back");
        }
        lastY = y;

        // 派蒙朝向跟荧同步：队长转身，队员立即跟上（转身由 CSS 过渡平滑）。
        // 不跟派蒙自己的速度走 —— 那会让小步滚动时她反应迟钝，
        // 原地反转时甚至和荧对着脸。
        var dir = widget.getAttribute("data-dir");
        paimonFlip = dir === "back" ? -1 : 1;

        // 反转瞬间：弹簧预充能，让她干脆地"嗖"一下绕到另一侧编队，
        // 而不是慢吞吞横穿。脉冲 ∝ 距离 —— 微反转时距离趋近于零，
        // 脉冲也随之趋近于零，不会抽风。
        if (paimon && dir !== lastDir) {
            lastDir = dir;
            var gap = paimonTarget() - pPos;
            if (Math.abs(gap) > 0.004) {
                pVel = Math.max(-P_PULSE_MAX, Math.min(P_PULSE_MAX, gap * P_PULSE_K));
            }
        }

        // 派蒙：reduced-motion 直接贴住目标；否则每步推弹簧前进。
        // 这里推一步是给"没有 rAF/gsap 的环境"兜底 —— 真实浏览器里
        // ticker 会接管连续积分，这里的离散步只是无害的重复采样。
        if (paimon) {
            if (reduced) {
                pVel = 0;
                pPos = paimonTarget();
                writePaimon();
            } else {
                wakePaimon();
                paimonTick(16);
            }
        }
    }

    /* ======================================================================
       拖拽 = 拖拽滚动条
       角色和轨道共用同一套拖拽：jump=true 时先把落点跳转到位，
       再从那里进入拖拽（和原生滚动条轨道的行为一致）。
       朝向不用在这里管 —— scroll 事件里的方向判断会跟着拖拽方向翻转。
       ====================================================================== */
    var dragging = false;
    var dragStartX = 0;
    var dragStartProgress = 0;

    function startDrag(e, jump) {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        dragging = true;
        widget.setAttribute("data-dragging", "");
        measureLane();
        dragStartX = e.clientX;
        if (jump) {
            dragStartProgress = (e.clientX - laneL0) / laneSpan;
            scrollToProgress(dragStartProgress);
            update();
        } else {
            dragStartProgress = currentProgress();
        }
        try {
            e.currentTarget.setPointerCapture(e.pointerId);
        } catch (err) {
            /* 个别环境不支持捕获；window 级监听兜底，拖拽照样可用 */
        }
        // 阻止图片拖拽和文本选择抢事件
        e.preventDefault();
    }

    function moveDrag(e) {
        if (!dragging) return;
        scrollToProgress(dragStartProgress + (e.clientX - dragStartX) / laneSpan);
        update();
    }

    function endDrag(e) {
        if (!dragging) return;
        dragging = false;
        widget.removeAttribute("data-dragging");
        try {
            rider.releasePointerCapture(e.pointerId);
        } catch (err) {
            /* 已经释放了就算了 */
        }
    }

    rider.addEventListener("pointerdown", function (e) {
        startDrag(e, false);
    });
    bar.addEventListener("pointerdown", function (e) {
        startDrag(e, true);
    });
    // 监听挂 window：即使 setPointerCapture 失败，拖出元素外也跟手
    window.addEventListener("pointermove", moveDrag, { passive: true });
    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);

    /* ---- 键盘（她可聚焦）----
       左/右与滚动方向一致：右 = 往下读。步长用比例不用像素，
       长页短页手感一致。 */
    rider.addEventListener("keydown", function (e) {
        if (maxScroll() < 40) return;
        var p = currentProgress();
        switch (e.key) {
            case "ArrowLeft":
            case "ArrowUp":
                scrollToProgress(p - 0.04);
                break;
            case "ArrowRight":
            case "ArrowDown":
                scrollToProgress(p + 0.04);
                break;
            case "PageUp":
                scrollToProgress(p - 0.25);
                break;
            case "PageDown":
                scrollToProgress(p + 0.25);
                break;
            case "Home":
                scrollToProgress(0);
                break;
            case "End":
                scrollToProgress(1);
                break;
            default:
                return;
        }
        // scroll 事件在本机 IAB 里不派发（rAF/MQL 同款怪癖）：由本脚本
        // 发起的滚动都手动同步一次状态。真实浏览器的滚轮/触摸滚动
        // 仍走 window 的 scroll 监听，两条路殊途同归到同一个 update()。
        update();
        e.preventDefault();
    });

    /* ---- 常规驱动 ---- */
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener(
        "resize",
        function () {
            measureLane();
            update();
        },
        { passive: true }
    );
    measureLane();
    update();

    /* 揭幕期间文档被整体下移撑高了一个视口（见 index.html 内联注释），
       此刻算出的 progress 是虚的。等幕布走完、布局定型后再校准一次。
       时长从 <head> 的内联样式读，不另立常量 —— 和 site.js 同一来源，
       两边才不会跑偏。 */
    function refreshAfterCurtain() {
        var v = getComputedStyle(document.documentElement)
            .getPropertyValue("--curtain-duration")
            .trim();
        var n = parseFloat(v);
        var ms = isFinite(n) ? (v.indexOf("ms") > -1 ? n : n * 1000) : 950;
        setTimeout(function () {
            measureLane();
            update();
        }, ms + 80);
    }

    document.addEventListener("ohto:revealed", refreshAfterCurtain, {
        once: true,
    });

    // 兜底：ohto:revealed 没来（加载页脚本被拦等）也要校准一次
    setTimeout(function () {
        measureLane();
        update();
    }, 5000);
})();
