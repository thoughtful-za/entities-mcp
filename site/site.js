(() => {
  const root = document.documentElement;
  root.classList.add("js");

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const mobileQuery = window.matchMedia("(max-width: 760px)");
  const motionToggle = document.querySelector(".motion-toggle");

  const state = {
    paused: false,
    reduced: reduceMotion.matches,
    mobile: mobileQuery.matches,
    pointerX: 0,
    pointerY: 0,
    targetX: 0,
    targetY: 0,
  };

  const canAnimate = () => !state.paused && !state.reduced && !document.hidden;

  if (motionToggle instanceof HTMLButtonElement && !state.reduced) {
    motionToggle.hidden = false;
    motionToggle.addEventListener("click", () => {
      state.paused = !state.paused;
      document.body.classList.toggle("motion-paused", state.paused);
      const full = motionToggle.querySelector(".motion-label-full");
      const short = motionToggle.querySelector(".motion-label-short");
      if (full) full.textContent = state.paused ? "Play motion" : "Pause motion";
      if (short) short.textContent = state.paused ? "Play" : "Pause";
    });
  }

  window.addEventListener("pointermove", (event) => {
    state.targetX = Math.max(-1, Math.min(1, (event.clientX / window.innerWidth) * 2 - 1));
    state.targetY = Math.max(-1, Math.min(1, (event.clientY / window.innerHeight) * 2 - 1));
  }, { passive: true });

  const rand = (seed) => {
    let value = seed % 2147483647;
    if (value <= 0) value += 2147483646;
    return () => {
      value = (value * 16807) % 2147483647;
      return (value - 1) / 2147483646;
    };
  };

  const CODE = ["01", "MCP", "id", "{}", "[]", "0x", "ai", "<>", "rec", "typ", "::", "fn"];

  function setupCanvas(canvas, cssWidth, cssHeight) {
    const dpr = Math.min(window.devicePixelRatio || 1, state.mobile ? 1.35 : 1.8);
    canvas.width = Math.max(1, Math.floor(cssWidth * dpr));
    canvas.height = Math.max(1, Math.floor(cssHeight * dpr));
    const context = canvas.getContext("2d", { alpha: true });
    if (!context) return null;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { context, dpr, width: cssWidth, height: cssHeight };
  }

  function createIris(canvas) {
    const rng = rand(90421);
    const ringCount = state.mobile ? 18 : 28;
    const rings = [];
    for (let r = 0; r < ringCount; r += 1) {
      const t = r / (ringCount - 1);
      const radius = 0.075 + t * 0.4;
      const count = Math.round((state.mobile ? 70 : 140) + t * (state.mobile ? 120 : 280));
      const particles = [];
      for (let i = 0; i < count; i += 1) {
        particles.push({
          angle: (Math.PI * 2 * i) / count + rng() * 0.04,
          jitter: (rng() - 0.5) * 0.01,
          size: 0.5 + rng() * (t < 0.32 ? 1.7 : 1.2),
          heat: rng(),
        });
      }
      rings.push({
        radius,
        speed: (r % 2 === 0 ? 1 : -1) * (0.03 + (1 - t) * 0.08),
        swirl: 0.28 + t * 0.7,
        particles,
        code: r === 5 || r === 11 || r === ringCount - 3,
      });
    }

    const fibers = Array.from({ length: state.mobile ? 110 : 220 }, (_, i) => ({
      angle: (Math.PI * 2 * i) / (state.mobile ? 110 : 220),
      inner: 0.034 + rng() * 0.01,
      outer: 0.24 + rng() * 0.18,
      bend: (rng() - 0.5) * 0.55,
      beads: 12 + Math.floor(rng() * 12),
    }));

    const dust = Array.from({ length: state.mobile ? 340 : 1100 }, () => ({
      angle: rng() * Math.PI * 2,
      radius: 0.16 + rng() * 0.36,
      size: 0.4 + rng() * 1.6,
      speed: (rng() - 0.5) * 0.045,
      alpha: 0.16 + rng() * 0.55,
    }));

    const blocks = Array.from({ length: state.mobile ? 8 : 16 }, () => ({
      x: rng(),
      y: rng(),
      w: 28 + rng() * 54,
      h: 14 + rng() * 18,
      speed: 3 + rng() * 8,
      alpha: 0.1 + rng() * 0.14,
    }));

    const circuits = Array.from({ length: state.mobile ? 9 : 16 }, () => ({
      radius: 0.2 + rng() * 0.26,
      start: rng() * Math.PI * 2,
      sweep: 0.35 + rng() * 0.8,
      speed: (rng() - 0.5) * 0.035,
    }));

    let twitchUntil = 0;
    let nextTwitch = 2.6;
    let twitch = 0;
    let visible = true;
    let raf = 0;
    let last = 0;
    let time = 0;
    let view = null;
    const bloom = document.createElement("canvas");
    const bloomCtx = bloom.getContext("2d");

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const size = Math.max(240, Math.min(rect.width || 340, rect.height || rect.width || 340));
      view = setupCanvas(canvas, size, size);
      bloom.width = Math.max(1, Math.floor(size / 2));
      bloom.height = bloom.width;
    };

    const draw = (now, animate) => {
      if (!view) resize();
      if (!view) return;
      const { context, width, height } = view;
      const dt = animate ? Math.min(0.05, (now - last) / 1000 || 0.016) : 0;
      last = now;
      if (animate) time += dt;

      state.pointerX += (state.targetX - state.pointerX) * 0.055;
      state.pointerY += (state.targetY - state.pointerY) * 0.055;

      if (animate && time > nextTwitch) {
        twitchUntil = time + 0.08;
        nextTwitch = time + 3.4 + Math.random() * 3.6;
        twitch = (Math.random() - 0.5) * 0.065;
      }
      if (time > twitchUntil) twitch *= 0.8;

      const cx = width * 0.5 + state.pointerX * width * 0.03;
      const cy = height * 0.5 + state.pointerY * height * 0.026;
      const breath = 1 + Math.sin(time * 0.8) * (animate ? 0.03 : 0.01);
      const unit = Math.min(width, height);

      context.clearRect(0, 0, width, height);

      blocks.forEach((block, index) => {
        const x = ((block.x * width) + time * block.speed * (index % 2 === 0 ? 1 : -0.55) + state.pointerX * 12) % (width + 50) - 24;
        const y = block.y * height + Math.sin(time * 0.28 + index) * 7 + state.pointerY * 8;
        context.strokeStyle = `rgba(62, 224, 255, ${block.alpha + 0.08})`;
        context.strokeRect(x, y, block.w, block.h);
        context.fillStyle = `rgba(62, 224, 255, ${block.alpha})`;
        context.fillRect(x + 4, y + 5, block.w - 10, 1.1);
        context.fillRect(x + 4, y + 9, block.w * 0.45, 1.1);
      });

      const haze = context.createRadialGradient(cx, cy, unit * 0.03, cx, cy, unit * 0.52);
      haze.addColorStop(0, "rgba(244, 254, 255, 0.72)");
      haze.addColorStop(0.12, "rgba(140, 236, 255, 0.48)");
      haze.addColorStop(0.42, "rgba(43, 127, 255, 0.18)");
      haze.addColorStop(1, "rgba(3, 6, 12, 0)");
      context.fillStyle = haze;
      context.beginPath();
      context.arc(cx, cy, unit * 0.52, 0, Math.PI * 2);
      context.fill();

      context.save();
      context.translate(cx, cy);
      context.globalCompositeOperation = "lighter";
      const irisFiberCount = state.mobile ? 190 : 340;
      for (let i = 0; i < irisFiberCount; i += 1) {
        const angle = (Math.PI * 2 * i) / irisFiberCount + time * 0.018;
        const inner = unit * 0.04;
        const outer = unit * (0.145 + (i % 9) * 0.007);
        const mid = angle + Math.sin(i * 1.7 + time * 0.6) * 0.035;
        context.beginPath();
        context.moveTo(Math.cos(angle) * inner, Math.sin(angle) * inner);
        context.quadraticCurveTo(
          Math.cos(mid) * unit * 0.09,
          Math.sin(mid) * unit * 0.09,
          Math.cos(angle + 0.045) * outer,
          Math.sin(angle + 0.045) * outer,
        );
        context.strokeStyle = i % 4 === 0 ? "rgba(244, 254, 255, 0.58)" : "rgba(126, 220, 255, 0.34)";
        context.lineWidth = i % 5 === 0 ? 1.2 : 0.7;
        context.stroke();
      }
      context.restore();

      context.save();
      context.translate(cx, cy);
      context.rotate(time * 0.035 + twitch + state.pointerX * 0.045);
      context.globalCompositeOperation = "lighter";

      circuits.forEach((circuit) => {
        const radius = circuit.radius * unit * breath;
        context.strokeStyle = "rgba(90, 190, 255, 0.28)";
        context.lineWidth = 1;
        context.beginPath();
        context.arc(0, 0, radius, circuit.start + time * circuit.speed, circuit.start + circuit.sweep + time * circuit.speed);
        context.stroke();
      });

      fibers.forEach((fiber) => {
        const spin = time * 0.05 + twitch;
        context.beginPath();
        for (let b = 0; b < fiber.beads; b += 1) {
          const t = b / (fiber.beads - 1);
          const radius = (fiber.inner + (fiber.outer - fiber.inner) * t) * unit * breath;
          const angle = fiber.angle + spin + fiber.bend * t * t + t * 0.55;
          const x = Math.cos(angle) * radius;
          const y = Math.sin(angle) * radius;
          if (b === 0) context.moveTo(x, y);
          else context.lineTo(x, y);
          const hot = t < 0.34;
          context.fillStyle = hot ? "rgba(244, 254, 255, 0.96)" : "rgba(126, 220, 255, 0.7)";
          context.fillRect(x, y, hot ? 1.7 : 1.15, hot ? 1.7 : 1.15);
        }
        context.strokeStyle = "rgba(184, 246, 255, 0.28)";
        context.lineWidth = 0.85;
        context.stroke();
      });

      rings.forEach((ring, ringIndex) => {
        const radius = ring.radius * unit * breath;
        const spin = time * ring.speed + twitch * (ringIndex % 2 === 0 ? 1.3 : -1);
        ring.particles.forEach((particle) => {
          const angle = particle.angle + spin + particle.jitter + ring.swirl * (0.08 + ring.radius);
          const x = Math.cos(angle) * radius;
          const y = Math.sin(angle) * radius;
          const inner = ring.radius < 0.2;
          context.fillStyle = particle.heat > 0.88 || inner
            ? "rgba(244, 254, 255, 0.92)"
            : particle.heat > 0.5
              ? "rgba(154, 243, 255, 0.78)"
              : "rgba(62, 224, 255, 0.5)";
          context.fillRect(x, y, particle.size, particle.size);
        });

        if (ring.code) {
          context.font = `${Math.max(7, unit * 0.017)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
          context.fillStyle = "rgba(184, 246, 255, 0.38)";
          const labels = state.mobile ? 12 : 18;
          for (let i = 0; i < labels; i += 1) {
            const angle = spin * 0.65 + (Math.PI * 2 * i) / labels;
            context.save();
            context.rotate(angle);
            context.fillText(CODE[(i + ringIndex) % CODE.length], radius + 7, 0);
            context.restore();
          }
        }
      });

      dust.forEach((speck) => {
        const angle = speck.angle + time * speck.speed;
        const radius = speck.radius * unit * breath;
        context.fillStyle = `rgba(126, 214, 255, ${speck.alpha})`;
        context.fillRect(Math.cos(angle) * radius, Math.sin(angle) * radius, speck.size, speck.size);
      });

      context.restore();

      context.globalCompositeOperation = "source-over";
      const corona = context.createRadialGradient(cx, cy, unit * 0.018, cx, cy, unit * 0.2);
      corona.addColorStop(0, "rgba(244, 254, 255, 0.88)");
      corona.addColorStop(0.22, "rgba(180, 244, 255, 0.5)");
      corona.addColorStop(1, "rgba(62, 224, 255, 0)");
      context.save();
      context.globalCompositeOperation = "lighter";
      context.fillStyle = corona;
      context.beginPath();
      context.arc(cx, cy, unit * 0.16, 0, Math.PI * 2);
      context.fill();
      context.restore();

      const pupil = context.createRadialGradient(cx, cy, 0, cx, cy, unit * 0.085);
      pupil.addColorStop(0, "rgba(1, 3, 6, 0.98)");
      pupil.addColorStop(0.62, "rgba(3, 8, 14, 0.94)");
      pupil.addColorStop(1, "rgba(62, 224, 255, 0)");
      context.fillStyle = pupil;
      context.beginPath();
      context.arc(cx, cy, unit * 0.07 * breath, 0, Math.PI * 2);
      context.fill();

      context.beginPath();
      context.arc(cx, cy, unit * 0.078 * breath, 0, Math.PI * 2);
      context.strokeStyle = "rgba(184, 246, 255, 0.55)";
      context.lineWidth = 1.4;
      context.stroke();

      context.beginPath();
      context.arc(cx, cy, unit * 0.028, 0, Math.PI * 2);
      context.fillStyle = "rgba(1, 3, 6, 0.98)";
      context.fill();

      if (bloomCtx && !state.mobile) {
        bloomCtx.clearRect(0, 0, bloom.width, bloom.height);
        bloomCtx.filter = "blur(5px)";
        bloomCtx.drawImage(canvas, 0, 0, bloom.width, bloom.height);
        bloomCtx.filter = "none";
        context.save();
        context.globalCompositeOperation = "lighter";
        context.globalAlpha = 0.62;
        context.drawImage(bloom, 0, 0, width, height);
        context.restore();
      }

      root.classList.add("canvas-ready");
    };

    const loop = (now) => {
      raf = 0;
      if (!visible) return;
      draw(now, canAnimate());
      if (canAnimate()) raf = window.requestAnimationFrame(loop);
    };

    const start = () => {
      if (!raf) raf = window.requestAnimationFrame(loop);
    };
    const stop = () => {
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
    };

    const observer = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      if (visible) start();
      else stop();
    }, { rootMargin: "140px" });
    observer.observe(canvas);

    window.addEventListener("resize", () => {
      resize();
      draw(performance.now(), false);
    });

    resize();
    draw(performance.now(), false);
    if (canAnimate()) start();
    return { start, stop, redraw: () => draw(performance.now(), false) };
  }

  function createAmbient(canvas) {
    const rng = rand(33107);
    let particles = [];
    let view = null;
    let raf = 0;
    let time = 0;
    let last = 0;

    const rebuild = () => {
      const count = state.mobile ? 34 : 86;
      particles = Array.from({ length: count }, () => ({
        x: rng(),
        y: rng(),
        s: 0.6 + rng() * 1.6,
        v: 0.008 + rng() * 0.02,
        a: 0.08 + rng() * 0.26,
      }));
    };

    const resize = () => {
      view = setupCanvas(canvas, window.innerWidth, window.innerHeight);
    };

    const draw = (now, animate) => {
      if (!view) resize();
      if (!view) return;
      const dt = animate ? Math.min(0.05, (now - last) / 1000 || 0.016) : 0;
      last = now;
      if (animate) time += dt;
      const { context, width, height } = view;
      context.clearRect(0, 0, width, height);
      particles.forEach((particle, index) => {
        const y = ((particle.y + time * particle.v) % 1) * height;
        const x = particle.x * width + Math.sin(time * 0.2 + index) * 8 + state.pointerX * 10;
        context.fillStyle = `rgba(90, 190, 255, ${particle.a})`;
        context.fillRect(x, y, particle.s, particle.s);
      });
    };

    const loop = (now) => {
      raf = 0;
      draw(now, canAnimate());
      if (canAnimate()) raf = window.requestAnimationFrame(loop);
    };
    const start = () => {
      if (!raf) raf = window.requestAnimationFrame(loop);
    };
    const stop = () => {
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
    };

    window.addEventListener("resize", () => {
      resize();
      draw(performance.now(), false);
    });

    rebuild();
    resize();
    draw(performance.now(), false);
    if (canAnimate()) start();
    return { start, stop, redraw: () => draw(performance.now(), false) };
  }

  function createTerminal(canvas) {
    let view = null;
    let raf = 0;
    let time = 0;
    let last = 0;
    let visible = true;
    const rows = ["e19a", "e19b", "e19c", "e19d", "e19e", "e19f", "e1a0", "e1a1"];

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      view = setupCanvas(canvas, Math.max(120, rect.width || 240), Math.max(88, rect.height || 118));
    };

    const draw = (now, animate) => {
      if (!view) resize();
      if (!view) return;
      const dt = animate ? Math.min(0.05, (now - last) / 1000 || 0.016) : 0;
      last = now;
      if (animate) time += dt;
      const { context, width, height } = view;
      context.fillStyle = "rgba(3, 16, 24, 0.38)";
      context.fillRect(0, 0, width, height);
      context.font = `${width < 220 ? 9 : 11}px ui-monospace, SFMono-Regular, Consolas, monospace`;
      const cols = [8, width * 0.3, width * 0.62, width * 0.84];
      context.fillStyle = "rgba(3, 16, 24, 0.96)";
      context.fillRect(0, 0, width, 22);
      ["id", "type", "stat", "n"].forEach((label, i) => {
        context.fillStyle = "rgba(224, 161, 74, 0.92)";
        context.fillText(label, cols[i], 14);
      });
      context.save();
      context.beginPath();
      context.rect(0, 22, width, height - 22);
      context.clip();
      const offset = animate ? (time * 16) % 14 : 0;
      for (let r = 0; r < 10; r += 1) {
        const y = 36 + r * 14 - offset;
        if (y < 24 || y > height) continue;
        const vals = [
          rows[(r + Math.floor(time * 0.7)) % rows.length],
          ["people", "org", "product"][r % 3],
          r % 2 ? "ready" : "pend",
          String(18 + r * 4),
        ];
        vals.forEach((text, c) => {
          context.fillStyle = r % 2 ? "rgba(154, 243, 255, 0.92)" : "rgba(62, 224, 255, 0.78)";
          context.fillText(text, cols[c], y);
        });
      }
      context.restore();
      context.fillStyle = "rgba(62, 224, 255, 0.07)";
      for (let y = 0; y < height; y += 3) context.fillRect(0, y, width, 1);
    };

    const loop = (now) => {
      raf = 0;
      if (!visible) return;
      draw(now, canAnimate());
      if (canAnimate()) raf = window.requestAnimationFrame(loop);
    };
    const start = () => {
      if (!raf) raf = window.requestAnimationFrame(loop);
    };
    const stop = () => {
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
    };

    const observer = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      if (visible) start();
      else stop();
    }, { rootMargin: "80px" });
    observer.observe(canvas);

    window.addEventListener("resize", () => {
      resize();
      draw(performance.now(), false);
    });

    resize();
    draw(performance.now(), false);
    if (canAnimate()) start();
    return { start, stop, redraw: () => draw(performance.now(), false) };
  }

  const engines = [];
  const irisCanvas = document.querySelector(".iris-canvas");
  const ambientCanvas = document.querySelector(".ambient-canvas");
  const terminalCanvas = document.querySelector(".terminal-canvas");
  if (irisCanvas instanceof HTMLCanvasElement) engines.push(createIris(irisCanvas));
  if (ambientCanvas instanceof HTMLCanvasElement) engines.push(createAmbient(ambientCanvas));
  if (terminalCanvas instanceof HTMLCanvasElement) engines.push(createTerminal(terminalCanvas));

  const setParallax = () => {
    if (!canAnimate() || state.mobile) {
      root.style.setProperty("--parallax-far", "0px");
      root.style.setProperty("--parallax-near", "0px");
      return;
    }
    const y = window.scrollY;
    root.style.setProperty("--parallax-far", `${Math.round(y * -0.04)}px`);
    root.style.setProperty("--parallax-near", `${Math.round(y * -0.09)}px`);
  };
  window.addEventListener("scroll", setParallax, { passive: true });
  setParallax();

  const syncMotion = () => {
    state.reduced = reduceMotion.matches;
    if (motionToggle instanceof HTMLButtonElement) motionToggle.hidden = state.reduced;
    engines.forEach((engine) => {
      if (canAnimate()) engine.start();
      else {
        engine.stop();
        if (engine.redraw) engine.redraw();
      }
    });
    setParallax();
  };

  reduceMotion.addEventListener("change", syncMotion);
  mobileQuery.addEventListener("change", () => {
    state.mobile = mobileQuery.matches;
  });
  if (motionToggle instanceof HTMLButtonElement) motionToggle.addEventListener("click", syncMotion);
  document.addEventListener("visibilitychange", syncMotion);

  const docsToc = document.querySelector(".docs-toc");
  if (docsToc instanceof HTMLDetailsElement && window.matchMedia("(max-width: 979px)").matches) {
    docsToc.open = false;
  }

  const docsNav = document.querySelector(".docs-toc nav");
  if (docsNav) {
    if (CSS.supports("scroll-target-group: auto")) {
      docsNav.style.scrollTargetGroup = "auto";
      const syncAriaCurrent = () => {
        const currentLink = docsNav.querySelector("a:target-current");
        docsNav.querySelectorAll("a").forEach((link) => {
          if (link === currentLink) link.setAttribute("aria-current", "true");
          else link.removeAttribute("aria-current");
        });
      };
      syncAriaCurrent();
      document.addEventListener("scrollend", syncAriaCurrent);
    } else {
      const links = [...docsNav.querySelectorAll("a")];
      const sections = links
        .map((link) => document.querySelector(link.getAttribute("href") || ""))
        .filter((node) => node instanceof HTMLElement);
      const observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const id = entry.target.getAttribute("id");
          links.forEach((link) => {
            const active = link.getAttribute("href") === `#${id}`;
            link.classList.toggle("target-current", active);
            if (active) link.setAttribute("aria-current", "true");
            else link.removeAttribute("aria-current");
          });
        });
      }, { rootMargin: "-20% 0px -70% 0px", threshold: 0 });
      sections.forEach((section) => observer.observe(section));
    }
  }

  let lastCopyMessage = "";
  document.querySelectorAll(".copy-button").forEach((button) => {
    button.addEventListener("click", async () => {
      const block = button.closest(".code-block");
      const code = block?.querySelector("code");
      const status = block?.querySelector(".copy-status");
      const text = code?.innerText ?? "";
      let ok = false;
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        ok = false;
      }
      button.removeAttribute("data-copied");
      button.removeAttribute("data-failed");
      button.setAttribute(ok ? "data-copied" : "data-failed", "");
      if (status) {
        let message = ok ? "Copied" : "Copy failed";
        if (message === lastCopyMessage) message += "\u00A0";
        lastCopyMessage = message;
        status.textContent = "";
        requestAnimationFrame(() => {
          status.textContent = message;
        });
      }
      window.setTimeout(() => {
        button.removeAttribute("data-copied");
        button.removeAttribute("data-failed");
        if (status) status.textContent = "";
      }, 2000);
    });
  });

  const reveals = document.querySelectorAll(".reveal");
  if (state.reduced) {
    reveals.forEach((node) => node.classList.add("is-visible"));
  } else {
    const revealObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          revealObserver.unobserve(entry.target);
        }
      });
    }, { threshold: 0, rootMargin: "0px 0px -6% 0px" });
    reveals.forEach((node) => revealObserver.observe(node));
  }
})();
