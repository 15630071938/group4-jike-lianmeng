// Generate dense photo-realistic starfield into a single static render,
// then slowly animate subtle twinkle + meteors on top.
(function(){
    var c=document.getElementById('neuralCanvas');
    if(!c) return;
    var ctx=c.getContext('2d'),W,H,stars=[],meteors=[],time=0;
    var bgRendered=false, bgCanvas;

    function resize(){W=c.width=window.innerWidth;H=c.height=window.innerHeight;bgRendered=false;}
    resize();window.addEventListener('resize',resize);

    function renderStarfield(){
        bgCanvas=document.createElement('canvas');bgCanvas.width=W;bgCanvas.height=H;
        var bctx=bgCanvas.getContext('2d');
        // Deep sky gradient
        var g=bctx.createLinearGradient(0,0,W,H);
        g.addColorStop(0,'#030814');g.addColorStop(.5,'#070e1f');g.addColorStop(1,'#040a18');
        bctx.fillStyle=g;bctx.fillRect(0,0,W,H);

        // 3000+ stars — dense like real photo
        for(var i=0;i<3000;i++){
            var x=Math.random()*W,y=Math.random()*H;
            var r=Math.random();
            var size=r<.85?.15+Math.random()*.35:r<.97?.4+Math.random()*.7:.8+Math.random()*1.5;
            // Realistic star color: mostly white/blue-white, some warm
            var col;
            var cr=Math.random();
            if(cr<.6)col='rgba(220,225,240,'+(.4+Math.random()*.6)+')';
            else if(cr<.85)col='rgba(240,235,220,'+(.35+Math.random()*.55)+')';
            else if(cr<.95)col='rgba(200,210,230,'+(.3+Math.random()*.5)+')';
            else col='rgba(250,240,200,'+(.4+Math.random()*.5)+')';
            bctx.beginPath();bctx.arc(x,y,size,0,Math.PI*2);bctx.fillStyle=col;bctx.fill();
        }
        bgRendered=true;

        // Extract a subset for subtle twinkle animation
        stars=[];
        for(var i=0;i<200;i++){
            stars.push({x:Math.random()*W,y:Math.random()*H,r:.6+Math.random()*2,bright:.3+Math.random()*.7,speed:.01+Math.random()*.06,phase:Math.random()*Math.PI*2});
        }
    }

    function spawnMeteor(){
        var angle=Math.random()*Math.PI*.35+Math.PI*.08;
        var spd=.4+Math.random()*1.2;
        return{x:Math.random()*W*.85,y:Math.random()*H*.2-5,vx:Math.cos(angle)*spd,vy:Math.sin(angle)*spd,life:1,decay:.0005+Math.random()*.0018,size:.2+Math.random()*.9,trail:[]};
    }
    for(var i=0;i<10;i++)meteors.push(spawnMeteor());

    function draw(){
        if(!bgRendered)renderStarfield();
        // Draw static starfield
        ctx.drawImage(bgCanvas,0,0);

        // Subtle twinkle overlay on some stars
        for(var i=0;i<stars.length;i++){
            var s=stars[i];
            var bright=s.bright+Math.sin(time*s.speed+s.phase)*.15;
            if(bright<.15)continue;
            ctx.beginPath();ctx.arc(s.x,s.y,s.r,0,Math.PI*2);
            ctx.fillStyle='rgba(255,255,255,'+bright+')';ctx.fill();
            ctx.beginPath();ctx.arc(s.x,s.y,s.r*3,0,Math.PI*2);
            ctx.fillStyle='rgba(255,255,255,'+bright*.06+')';ctx.fill();
        }

        // Meteors
        for(var i=meteors.length-1;i>=0;i--){
            var m=meteors[i];m.x+=m.vx;m.y+=m.vy;m.life-=m.decay;
            m.trail.push({x:m.x,y:m.y});if(m.trail.length>35)m.trail.shift();
            if(m.trail.length>1){for(var j=0;j<m.trail.length-1;j++){var t=m.trail[j],tn=m.trail[j+1],progress=j/m.trail.length,alpha=progress*m.life*.35,w=m.size*progress*.35;ctx.strokeStyle='rgba(220,235,255,'+alpha+')';ctx.lineWidth=Math.max(.03,w);ctx.beginPath();ctx.moveTo(t.x,t.y);ctx.lineTo(tn.x,tn.y);ctx.stroke();}}
            if(m.life>.04){var g=ctx.createRadialGradient(m.x,m.y,0,m.x,m.y,m.size*5);g.addColorStop(0,'rgba(255,255,255,'+m.life*.4+')');g.addColorStop(1,'rgba(200,220,255,0)');ctx.fillStyle=g;ctx.beginPath();ctx.arc(m.x,m.y,m.size*5,0,Math.PI*2);ctx.fill();}
            if(m.life<=0||m.x>W+100||m.y>H+100){meteors.splice(i,1);setTimeout(function(){if(meteors.length<12)meteors.push(spawnMeteor())},400+Math.random()*3000);}
        }
        time++;requestAnimationFrame(draw);
    }
    draw();
})();
