(() => {
  const canvas = document.querySelector(".core-canvas");
  if (!(canvas instanceof HTMLCanvasElement)) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const context = canvas.getContext("2d");
  if (!context) return;

  const size = 640;
  canvas.width = size;
  canvas.height = size;

  let frame = 0;
  let raf = 0;

  const draw = () => {
    frame += 0.0035;
    context.clearRect(0, 0, size, size);
    const cx = size / 2;
    const cy = size / 2;

    context.save();
    context.translate(cx, cy);
    context.rotate(frame);
    context.strokeStyle = "rgba(62, 224, 255, 0.16)";
    context.lineWidth = 1;
    for (let i = 0; i < 48; i += 1) {
      const angle = (Math.PI * 2 * i) / 48;
      context.beginPath();
      context.moveTo(Math.cos(angle) * 78, Math.sin(angle) * 78);
      context.lineTo(Math.cos(angle) * 250, Math.sin(angle) * 250);
      context.stroke();
    }
    context.restore();

    raf = window.requestAnimationFrame(draw);
  };

  const start = () => {
    if (!raf) raf = window.requestAnimationFrame(draw);
  };
  const stop = () => {
    if (raf) window.cancelAnimationFrame(raf);
    raf = 0;
  };

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stop();
    else start();
  });

  start();
})();
