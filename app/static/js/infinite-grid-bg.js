// 2D square grid — white bg, black grid, bottom-left blue glow, mouse spotlight
(function(){
    var c = document.getElementById('gridCanvas');
    if (!c) return;
    var ctx = c.getContext('2d'), W, H;
    var CELL = 56;
    var time = 0;

    // Mouse position (default center)
    var mx = -9999, my = -9999;
    document.addEventListener('mousemove', function(e) {
        mx = e.clientX;
        my = e.clientY;
    });

    function resize() {
        W = c.width = window.innerWidth;
        H = c.height = window.innerHeight;
    }
    resize();
    window.addEventListener('resize', resize);

    function draw() {
        ctx.clearRect(0, 0, W, H);

        // ---- 1. White background ----
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, W, H);

        // ---- 2. Grid lines ----
        var alpha = 0.45 + Math.sin(time * 0.008) * 0.04;
        var x0 = -CELL + ((time * 0.35) % CELL);

        ctx.strokeStyle = 'rgba(0, 0, 0, ' + alpha + ')';
        ctx.lineWidth = 1.0;
        ctx.beginPath();
        for (var x = x0; x < W + CELL; x += CELL) {
            ctx.moveTo(x, 0);
            ctx.lineTo(x, H);
        }
        for (var y = x0; y < H + CELL; y += CELL) {
            ctx.moveTo(0, y);
            ctx.lineTo(W, y);
        }
        ctx.stroke();

        // ---- 3. Fog/frost overlay with mouse spotlight hole ----
        var fog = ctx.createRadialGradient(
            mx || W / 2, my || H / 2, 90,   // clear circle at cursor
            mx || W / 2, my || H / 2, 260   // fade zone
        );
        fog.addColorStop(0, 'rgba(255, 255, 255, 0)');           // center: fully clear
        fog.addColorStop(0.2, 'rgba(255, 255, 255, 0)');        // sharp clear circle
        fog.addColorStop(0.35, 'rgba(255, 255, 255, 0.25)');    // transition
        fog.addColorStop(0.55, 'rgba(255, 255, 255, 0.55)');    // fog zone
        fog.addColorStop(0.78, 'rgba(255, 255, 255, 0.72)');    // dense fog
        fog.addColorStop(1, 'rgba(255, 255, 255, 0.9)');        // outer: heavy fog

        ctx.fillStyle = fog;
        ctx.fillRect(0, 0, W, H);

        // ---- 4. Bottom-left blue glow (drawn AFTER fog — always sharp) ----
        var glowR = Math.max(W, H) * 0.8;
        var blGlow = ctx.createRadialGradient(0, H, 15, 0, H, glowR);
        blGlow.addColorStop(0, 'rgba(10, 100, 200, 0.45)');
        blGlow.addColorStop(0.15, 'rgba(10, 90, 190, 0.3)');
        blGlow.addColorStop(0.35, 'rgba(5, 70, 170, 0.14)');
        blGlow.addColorStop(0.6, 'rgba(5, 50, 150, 0.04)');
        blGlow.addColorStop(1, 'rgba(255, 255, 255, 0)');
        ctx.fillStyle = blGlow;
        ctx.fillRect(0, 0, W, H);

        // ---- 5. Top-right warm red glow (always sharp) ----
        var rdGlow = ctx.createRadialGradient(W, 0, 15, W, 0, glowR);
        rdGlow.addColorStop(0, 'rgba(210, 60, 40, 0.45)');
        rdGlow.addColorStop(0.15, 'rgba(200, 50, 30, 0.3)');
        rdGlow.addColorStop(0.35, 'rgba(180, 35, 20, 0.14)');
        rdGlow.addColorStop(0.6, 'rgba(160, 25, 15, 0.04)');
        rdGlow.addColorStop(1, 'rgba(255, 255, 255, 0)');
        ctx.fillStyle = rdGlow;
        ctx.fillRect(0, 0, W, H);

        time++;
        requestAnimationFrame(draw);
    }
    draw();
})();
