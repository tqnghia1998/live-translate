(() => {
  if (!/^https?:$/.test(location.protocol) || globalThis.liveTranslatorYoutubePlayer) return;
  globalThis.liveTranslatorYoutubePlayer = true;
  let disconnect;

  function isYoutubeWatch() {
    return (location.hostname === 'www.youtube.com' || location.hostname === 'm.youtube.com') &&
      location.pathname === '/watch';
  }

  function collectVideos(root, out = []) {
    if (!root || typeof root.querySelectorAll !== 'function') return out;
    for (const video of root.querySelectorAll('video')) {
      out.push(video);
    }
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) collectVideos(el.shadowRoot, out);
    }
    return out;
  }

  function scoreVideo(v, currentVideo) {
    if (!v?.isConnected) return -1;
    const rect = typeof v.getBoundingClientRect === 'function'
      ? v.getBoundingClientRect()
      : { width: v.videoWidth || 0, height: v.videoHeight || 0 };
    const layoutArea = Math.max(0, rect.width) * Math.max(0, rect.height);
    const hasNative = v.videoWidth >= 64 && v.videoHeight >= 64;
    const hasSource = Boolean(v.currentSrc || v.src || v.srcObject || v.readyState >= 1);
    if (!hasNative && layoutArea < 160 * 90) return -1;
    if (!hasNative && !hasSource) return -1;

    let score = 0;
    if (!v.paused && !v.ended) score += 1_000_000;
    if (!v.muted && (typeof v.volume !== 'number' || v.volume > 0)) score += 500_000;
    if (v.readyState >= 2 && hasNative) score += 200_000;
    score += Math.min(layoutArea, 4_000_000) / 10;
    if (hasNative) score += Math.min(v.videoWidth * v.videoHeight, 8_294_400) / 100;
    if (v === currentVideo) score += 25_000;
    return score;
  }

  function findMainVideo(currentVideo = null) {
    if (isYoutubeWatch()) {
      return document.querySelector('#movie_player video.html5-main-video');
    }
    let best = null;
    let bestScore = -1;
    for (const candidate of collectVideos(document)) {
      const score = scoreVideo(candidate, currentVideo);
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
      }
    }
    return best;
  }

  globalThis.liveTranslatorProbeVideo = () => {
    const player = findMainVideo(null);
    if (!player) return -1;
    return isYoutubeWatch() ? 2_500_000 : scoreVideo(player, null);
  };

  function connect(reply) {
    const relay = chrome.runtime.connect({ name: 'youtube-player' });
    let connected = true;
    let failed = false;
    let limits;
    let video;
    let captureStream;
    let activeVideoTrack;
    let activeReader;
    let trackGen = 0;
    let usingTrackCapture = false;
    let pendingRateRefresh = false;
    let reloadOriginTrack = null;
    let frameRequest;
    let encoder;
    let width;
    let height;
    let lastFrameAt = 0;
    let lastReattachAt = 0;
    let lastFullVideoScanAt = 0;
    let nextEncodeAt = -Infinity;
    let lastKeyAt = -Infinity;
    let lastTimestampUs = -1;
    let pausedEncodedTime = null;
    let waiting = false;
    let needsKey = true;
    let pendingFrames = 0;
    let binaryMessages = false;
    let pendingReply = reply;
    let poll;
    let geometryRaf = 0;
    let lastGeometryKey = '';
    let geometryObserver = null;
    const timer = setTimeout(() => stop('Desktop connection did not respond.'), 6000);

    function sendGeometry(force = false) {
      if (!connected || failed) return;
      const win = typeof window !== 'undefined' ? window : null;
      const doc = typeof document !== 'undefined' ? document : null;
      if (!win || !doc) return;
      const vw = Math.max(0, Math.round(win.innerWidth || 0));
      const vh = Math.max(0, Math.round(win.innerHeight || 0));
      let payload;
      const inPip = Boolean(doc.pictureInPictureElement && doc.pictureInPictureElement === video);
      if (!video || !video.isConnected || doc.hidden || inPip || vw < 160 || vh < 90 ||
          typeof video.getBoundingClientRect !== 'function') {
        payload = { type: 'geometry', visible: false };
      } else {
        let offsetX = 0;
        let offsetY = 0;
        let topVw = vw;
        let topVh = vh;
        let topFullscreen = Boolean(doc.fullscreenElement);
        let crossOriginIframe = false;
        try {
          let curWin = win;
          while (curWin && curWin !== curWin.top) {
            const frameEl = curWin.frameElement;
            if (!frameEl) {
              crossOriginIframe = true;
              break;
            }
            const fr = frameEl.getBoundingClientRect();
            offsetX += fr.left;
            offsetY += fr.top;
            curWin = curWin.parent;
          }
          if (!crossOriginIframe && curWin) {
            topVw = Math.max(0, Math.round(curWin.innerWidth || vw));
            topVh = Math.max(0, Math.round(curWin.innerHeight || vh));
            topFullscreen = Boolean(curWin.document?.fullscreenElement || doc.fullscreenElement);
          }
        } catch {
          crossOriginIframe = true;
        }
        if (crossOriginIframe) {
          payload = { type: 'geometry', visible: false };
        } else {
          const r = video.getBoundingClientRect();
          // Compute true painted content rect inside `<video>` (`object-fit: contain` letterboxing/pillarboxing).
          // Videos using `object-fit: cover` or `fill` (e.g., YouTube Shorts / Reels) paint the full element box.
          let contentLeft = r.left + offsetX;
          let contentTop = r.top + offsetY;
          let contentW = r.width;
          let contentH = r.height;
          const objectFit = typeof win.getComputedStyle === 'function'
            ? (win.getComputedStyle(video)?.objectFit || 'contain')
            : 'contain';
          if (
            (objectFit === 'contain' || objectFit === 'scale-down') &&
            video.videoWidth > 0 &&
            video.videoHeight > 0 &&
            contentW > 0 &&
            contentH > 0
          ) {
            const videoAR = video.videoWidth / video.videoHeight;
            const boxAR = contentW / contentH;
            if (Math.abs(videoAR - boxAR) > 0.02) {
              if (boxAR > videoAR) {
                const fittedW = contentH * videoAR;
                contentLeft += (contentW - fittedW) / 2;
                contentW = fittedW;
              } else {
                const fittedH = contentW / videoAR;
                contentTop += (contentH - fittedH) / 2;
                contentH = fittedH;
              }
            }
          }
          const left = Math.round(contentLeft);
          const top = Math.round(contentTop);
          const widthPx = Math.round(contentW);
          const heightPx = Math.round(contentH);
          const clipLeft = Math.max(0, left);
          const clipTop = Math.max(0, top);
          const clipRight = Math.min(topVw, left + widthPx);
          const clipBottom = Math.min(topVh, top + heightPx);
          const clipW = Math.max(0, clipRight - clipLeft);
          const clipH = Math.max(0, clipBottom - clipTop);
          const totalArea = Math.max(1, widthPx * heightPx);
          const visibleRatio = (clipW * clipH) / totalArea;
          const visible = clipW >= 160 && clipH >= 90 && visibleRatio >= 0.35;
          payload = {
            type: 'geometry',
            visible,
            videoRect: { left, top, width: widthPx, height: heightPx },
            clipRect: { left: clipLeft, top: clipTop, width: clipW, height: clipH },
            viewport: { width: topVw, height: topVh },
            isFullscreen: topFullscreen,
          };
        }
      }
      const key = JSON.stringify(payload);
      if (!force && key === lastGeometryKey) return;
      lastGeometryKey = key;
      relay.postMessage(payload);
    }

    function scheduleGeometry() {
      if (!connected || failed || geometryRaf) return;
      if (typeof requestAnimationFrame === 'function') {
        geometryRaf = requestAnimationFrame(() => {
          geometryRaf = 0;
          sendGeometry();
        });
      } else {
        sendGeometry();
      }
    }

    function stopGeometryWatchers() {
      if (geometryRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(geometryRaf);
      }
      geometryRaf = 0;
      if (geometryObserver) {
        try { geometryObserver.disconnect(); } catch {}
        geometryObserver = null;
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('scroll', scheduleGeometry, true);
        window.removeEventListener('resize', scheduleGeometry);
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', scheduleGeometry);
        document.removeEventListener('fullscreenchange', scheduleGeometry);
      }
      video?.removeEventListener?.('enterpictureinpicture', scheduleGeometry);
      video?.removeEventListener?.('leavepictureinpicture', scheduleGeometry);
    }

    function startGeometryWatchers(current) {
      stopGeometryWatchers();
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('scroll', scheduleGeometry, { passive: true, capture: true });
        window.addEventListener('resize', scheduleGeometry, { passive: true });
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', scheduleGeometry);
        document.addEventListener('fullscreenchange', scheduleGeometry);
      }
      current?.addEventListener?.('enterpictureinpicture', scheduleGeometry);
      current?.addEventListener?.('leavepictureinpicture', scheduleGeometry);
      if (typeof ResizeObserver === 'function') {
        geometryObserver = new ResizeObserver(scheduleGeometry);
        try {
          geometryObserver.observe(current);
          if (typeof document !== 'undefined' && document.documentElement) {
            geometryObserver.observe(document.documentElement);
          }
        } catch {}
      }
      sendGeometry(true);
    }

    function disposeEncoder() {
      if (encoder && encoder.state !== 'closed') encoder.close();
      encoder = null;
      needsKey = true;
      nextEncodeAt = -Infinity;
      lastKeyAt = -Infinity;
    }

    function stopTrackReader() {
      trackGen++;
      const reader = activeReader;
      activeReader = null;
      if (reader) void reader.cancel().catch(() => {});
      if (activeVideoTrack) {
        try { activeVideoTrack.stop(); } catch {}
        activeVideoTrack = null;
      }
    }

    function detachSource() {
      stopTrackReader();
      if (captureStream) {
        captureStream.removeEventListener('addtrack', onStreamAddTrack);
        for (const track of captureStream.getTracks()) {
          try { track.stop(); } catch {}
        }
        captureStream = null;
      }
      if (frameRequest !== undefined) video?.cancelVideoFrameCallback(frameRequest);
      frameRequest = undefined;
      video?.removeEventListener('loadeddata', onVideoLoadedData);
      video?.removeEventListener('emptied', onVideoEmptied);
      usingTrackCapture = false;
      pendingRateRefresh = false;
      reloadOriginTrack = null;
      pausedEncodedTime = null;
    }

    function stop(message) {
      if (!connected) return;
      connected = false;
      clearTimeout(timer);
      clearInterval(poll);
      stopGeometryWatchers();
      detachSource();
      video = null;
      disposeEncoder();
      try { relay.postMessage({ type: 'geometry', visible: false }); } catch {}
      relay.disconnect();
      pendingReply?.({ ok: false, message });
      pendingReply = null;
    }

    function unavailable() {
      if (waiting) return;
      waiting = true;
      disposeEncoder();
      relay.postMessage({ type: 'waiting' });
    }

    function unsupported() {
      if (!connected || failed) return;
      failed = true;
      clearInterval(poll);
      detachSource();
      disposeEncoder();
      relay.postMessage({ type: 'unsupported' });
      setTimeout(() => stop('The player does not expose video frames or a compatible H.264 encoder.'), 1000);
    }

    function encodeSource(source, srcW, srcH, now) {
      if (!connected || failed || !video?.isConnected || srcW < 2 || srcH < 2) return;
      const scale = Math.min(1, limits.maxWidth / srcW, limits.maxHeight / srcH);
      const w = Math.floor(srcW * scale / 2) * 2;
      const h = Math.floor(srcH * scale / 2) * 2;
      if (w < 2 || h < 2) return;
      const paused = video.paused;
      const mediaTime = video.currentTime;
      if (paused && !needsKey && pausedEncodedTime === mediaTime && width === w && height === h) return;
      const minInterval = 1000 / limits.fps;
      if (now < nextEncodeAt - minInterval * 0.25 || pendingFrames >= 10) return;
      waiting = false;
      try {
        if (!encoder || width !== w || height !== h) {
          disposeEncoder();
          width = w;
          height = h;
          const next = new VideoEncoder({
            output(chunk) {
              if (encoder !== next || !connected) return;
              if (pendingFrames >= 10 || chunk.byteLength > 2 * 1024 * 1024 - 21) {
                needsKey = true;
                return;
              }
              const key = chunk.type === 'key';
              if (needsKey && !key) return;
              if (key) needsKey = false;
              const packet = new Uint8Array(21 + chunk.byteLength);
              const header = new DataView(packet.buffer);
              header.setUint32(0, chunk.byteLength, true);
              header.setBigUint64(4, BigInt(chunk.timestamp), true);
              const encodeAgeMs = Math.max(0, performance.now() - chunk.timestamp / 1000);
              header.setBigUint64(12, BigInt(Math.round(Date.now() - encodeAgeMs)), true);
              packet[20] = Number(key);
              chunk.copyTo(packet.subarray(21));
              pendingFrames++;
              relay.postMessage({ type: 'frame', packet: binaryMessages ? packet : packet.toBase64() });
            },
            error() { if (encoder === next) unsupported(); },
          });
          encoder = next;
          encoder.configure({
            codec: w > 1920 || h > 1080 ? 'avc1.420034' : 'avc1.42002a',
            width, height, framerate: limits.fps,
            bitrate: w > 1920 || h > 1080 ? 18_000_000 : w > 1280 || h > 720 ? 10_000_000 : 4_000_000,
            hardwareAcceleration: 'prefer-hardware', latencyMode: 'realtime', avc: { format: 'annexb' },
          });
        }
        if (encoder.encodeQueueSize >= 3) return;
        const tsUs = Math.max(lastTimestampUs + 1, Math.round(now * 1000));
        const frame = new VideoFrame(source, { timestamp: tsUs, alpha: 'discard' });
        try {
          const keyFrame = needsKey || now - lastKeyAt >= 1500;
          encoder.encode(frame, { keyFrame });
          lastTimestampUs = tsUs;
          if (keyFrame) lastKeyAt = now;
          nextEncodeAt = nextEncodeAt === -Infinity || now - nextEncodeAt > minInterval * 2
            ? now + minInterval
            : nextEncodeAt + minInterval;
          pausedEncodedTime = paused ? mediaTime : null;
        } finally {
          frame.close();
        }
      } catch {
        unsupported();
      }
    }

    function encodeElement(now) {
      if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
      encodeSource(video, video.videoWidth, video.videoHeight, now);
    }

    function pickLiveVideoTrack(stream) {
      const live = stream.getVideoTracks().filter((t) => t.readyState === 'live');
      for (let i = live.length - 1; i >= 0; i--) {
        if (!live[i].muted) return live[i];
      }
      return live[live.length - 1] ?? null;
    }

    async function readTrackFrames(track, gen) {
      let reader;
      let receivedCount = 0;
      try {
        const processor = new MediaStreamTrackProcessor({ track });
        reader = processor.readable.getReader();
        activeReader = reader;
        while (connected && !failed && gen === trackGen) {
          const { value: srcFrame, done } = await reader.read();
          if (done) break;
          receivedCount++;
          try {
            if (connected && !failed && gen === trackGen) {
              const now = performance.now();
              lastFrameAt = now;
              const srcW = srcFrame.displayWidth || srcFrame.codedWidth || video?.videoWidth || 0;
              const srcH = srcFrame.displayHeight || srcFrame.codedHeight || video?.videoHeight || 0;
              encodeSource(srcFrame, srcW, srcH, now);
            }
          } finally {
            srcFrame.close();
          }
          // After a media source reload (SPA navigation / ad transition), Chromium's auto-added
          // captureStream track can default to 30fps before playback cadence is known. Once a few
          // frames have decoded, one fresh captureStream() locks onto the video's true native rate.
          if (pendingRateRefresh && track !== reloadOriginTrack && receivedCount >= 8 &&
              video && !video.paused && video.readyState >= 3) {
            pendingRateRefresh = false;
            reloadOriginTrack = null;
            const rate = track.getSettings?.().frameRate;
            if (!rate || rate < limits.fps - 1) {
              reattachTrackCapture();
              return;
            }
          }
        }
      } catch {
        if (receivedCount === 0 && connected && !failed && gen === trackGen && video) {
          const current = video;
          detachSource();
          if (!startRvfcFallback(current)) unsupported();
          return;
        }
      } finally {
        if (activeReader === reader) activeReader = null;
        if (reader) void reader.cancel().catch(() => {});
        if (connected && !failed && gen === trackGen && activeVideoTrack === track) {
          activeVideoTrack = null;
        }
      }
    }

    function attachVideoTrack(track) {
      if (!connected || failed || !track || track.kind !== 'video' || track.readyState !== 'live') return;
      if (track === activeVideoTrack) return;
      stopTrackReader();
      activeVideoTrack = track;
      pausedEncodedTime = null;
      lastFrameAt = performance.now();
      void readTrackFrames(track, trackGen);
    }

    function onStreamAddTrack(event) {
      if (!connected || failed) return;
      const track = event.track;
      if (!track) return;
      if (track.kind === 'audio') {
        try { track.stop(); } catch {}
        return;
      }
      if (track.kind === 'video') attachVideoTrack(track);
    }

    function startTrackCapture(current) {
      if (typeof globalThis.MediaStreamTrackProcessor !== 'function') return false;
      const srcObj = current.srcObject;
      if (srcObj && typeof srcObj.getVideoTracks === 'function') {
        const srcTrack = pickLiveVideoTrack(srcObj);
        if (!srcTrack || typeof srcTrack.clone !== 'function') return false;
        let cloned;
        try {
          cloned = srcTrack.clone();
        } catch {
          return false;
        }
        usingTrackCapture = true;
        lastReattachAt = performance.now();
        lastFrameAt = lastReattachAt;
        attachVideoTrack(cloned);
        if (current.paused && current.readyState >= 2) encodeElement(lastFrameAt);
        return true;
      }
      if (typeof current.captureStream !== 'function') return false;
      let stream;
      try {
        stream = current.captureStream();
      } catch {
        return false;
      }
      captureStream = stream;
      usingTrackCapture = true;
      lastReattachAt = performance.now();
      lastFrameAt = lastReattachAt;
      stream.addEventListener('addtrack', onStreamAddTrack);
      for (const audioTrack of stream.getAudioTracks()) {
        try { audioTrack.stop(); } catch {}
      }
      const initialTrack = pickLiveVideoTrack(stream);
      if (initialTrack) attachVideoTrack(initialTrack);
      if (current.paused && current.readyState >= 2) encodeElement(lastFrameAt);
      return true;
    }

    function startRvfcFallback(current) {
      if (typeof current.requestVideoFrameCallback !== 'function') return false;
      const onFrame = (now) => {
        if (video !== current || !connected || failed) return;
        frameRequest = undefined;
        lastFrameAt = now;
        encodeElement(now);
        if (connected && !failed) frameRequest = current.requestVideoFrameCallback(onFrame);
      };
      lastFrameAt = performance.now();
      frameRequest = current.requestVideoFrameCallback(onFrame);
      encodeElement(lastFrameAt);
      return true;
    }

    function attachPlayer(current) {
      current.addEventListener('loadeddata', onVideoLoadedData);
      current.addEventListener('emptied', onVideoEmptied);
      reloadOriginTrack = null;
      pendingRateRefresh = current.readyState < 3;
      startGeometryWatchers(current);
      if (!startTrackCapture(current) && !startRvfcFallback(current)) {
        unsupported();
      }
    }

    function onVideoEmptied() {
      if (!connected || failed || !usingTrackCapture) return;
      reloadOriginTrack = activeVideoTrack;
      pendingRateRefresh = true;
    }

    function reattachTrackCapture() {
      if (!connected || failed || !video) return;
      const current = video;
      detachSource();
      video = current;
      attachPlayer(current);
    }

    function onVideoLoadedData() {
      if (!connected || failed || !video || !usingTrackCapture) return;
      if (activeVideoTrack && activeVideoTrack.readyState === 'live' && !activeVideoTrack.muted) return;
      const nextTrack = captureStream ? pickLiveVideoTrack(captureStream) : null;
      if (nextTrack && nextTrack !== activeVideoTrack) {
        attachVideoTrack(nextTrack);
      } else if (!nextTrack && performance.now() - lastReattachAt >= 500) {
        reattachTrackCapture();
      }
    }

    function observeVideo() {
      if (!connected || failed) return;
      const now = performance.now();
      // Avoid 4 Hz full-DOM `querySelectorAll('*')` scans on non-YouTube pages while our
      // attached `<video>` is connected and actively playing; re-scan immediately if missing/paused
      // or at most every 2s to notice a better candidate.
      const attachedHealthy =
        video &&
        video.isConnected &&
        !video.paused &&
        !video.ended &&
        video.readyState >= 2;
      let player = video;
      if (!attachedHealthy || isYoutubeWatch() || now - lastFullVideoScanAt >= 2000) {
        lastFullVideoScanAt = now;
        player = findMainVideo(video);
      }
      if (player !== video) {
        stopGeometryWatchers();
        detachSource();
        if (video) unavailable();
        video = player;
        if (video) attachPlayer(video);
        else sendGeometry();
      }
      if (!video) {
        unavailable();
        return;
      }
      sendGeometry();
      if (!video.paused && now - lastFrameAt > 1800) {
        unavailable();
        if (usingTrackCapture) {
          const trackDead = !activeVideoTrack || activeVideoTrack.readyState !== 'live' || activeVideoTrack.muted;
          if ((trackDead && video.readyState >= 2 && now - lastReattachAt > 1800) ||
              (video.readyState >= 3 && now - lastReattachAt > 3000)) {
            reattachTrackCapture();
          }
        }
      }
    }

    relay.onMessage.addListener((message) => {
      if (message?.type === 'error') {
        stop(message.message);
        return;
      }
      if (message?.type === 'ack') {
        pendingFrames = Math.max(0, pendingFrames - 1);
        if (message.dropped) needsKey = true;
        return;
      }
      if (message?.type === 'request-geometry') {
        sendGeometry(true);
        return;
      }
      if (message?.type === 'request-keyframe') {
        needsKey = true;
        pausedEncodedTime = null;
        if (video?.paused && video.readyState >= 2) {
          encodeElement(performance.now());
        }
        return;
      }
      if (limits || message?.type !== 'limits') return;
      const config = message.limits;
      if (!config || typeof config !== 'object') {
        stop('Invalid desktop capture settings.');
        return;
      }
      const { maxWidth, maxHeight, fps } = config;
      if (![maxWidth, maxHeight, fps].every(Number.isInteger) ||
          maxWidth < 2 || maxWidth > 3840 || maxHeight < 2 || maxHeight > 2160 || fps < 1 || fps > 60) {
        stop('Invalid desktop capture settings.');
        return;
      }
      limits = config;
      binaryMessages = message.binaryProbe instanceof Uint8Array;
      clearTimeout(timer);
      pendingReply?.({ ok: true });
      pendingReply = null;
      poll = setInterval(observeVideo, 250);
      observeVideo();
    });
    relay.onDisconnect.addListener(() => stop('Start translation with Video Player selected in Live Translator.'));
    relay.postMessage({ type: 'connect' });
    return () => stop('Replaced by a new connection.');
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || message?.type !== 'connect-youtube-player') return;
    const hasTrackCapture = typeof HTMLVideoElement.prototype.captureStream === 'function' &&
      typeof globalThis.MediaStreamTrackProcessor === 'function';
    const hasRvfc = typeof HTMLVideoElement.prototype.requestVideoFrameCallback === 'function';
    if (!globalThis.VideoEncoder || !globalThis.VideoFrame || (!hasTrackCapture && !hasRvfc)) {
      reply({ ok: false, message: 'This browser version does not support direct video capture.' });
      return;
    }
    disconnect?.();
    disconnect = connect(reply);
    return true;
  });
})();
