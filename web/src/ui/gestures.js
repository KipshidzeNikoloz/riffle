export function attachGestures({
  getStageEl,
  getSlideBodyEl,
  getSlidesTrackEl,
  isStreamActive,
  isModalOpen,
  isAtFirstPost,
  isAtFirstSlide,
  isAtLastSlide,
  onNextPost,
  onPrevPost,
  onNextSlide,
  onPrevSlide,
  onSnapToSlide,
  onSwipePastEnd,
  onSwipeRightAtStart,
  onDoubleTapLike,
  onOpenReader,
  onCloseModal,
  onToggleSave,
  onToggleLike,
  onMuteBlog,
  onToggleTune,
  onToggleTheme
}) {
  const DRAG_THRESHOLD = 10;
  let pointerState = null;
  let touchBoundaryState = null;
  let touchSwipeFallback = null;
  let touchAllowsNativeScroll = false;
  let lastTapAt = 0;
  let lastTapX = 0;
  let lastTapY = 0;
  let singleTapTimer = null;
  let wheelLocked = false;
  let wheelUnlockTimer = null;
  let wheelAccX = 0;
  let wheelAccY = 0;
  let wheelAccTimer = null;
  let boundaryHandledAt = 0;
  let suppressClickUntil = 0;
  let suppressClickTimer = null;

  function isInteractiveTarget(target) {
    if (!target || typeof target.closest !== 'function') return false;
    return Boolean(
      target.closest(
        'button, a, input, textarea, select, label, summary, [contenteditable=""], [contenteditable="true"]'
      )
    );
  }

  function isNoDragTarget(target) {
    if (!target || typeof target.closest !== 'function') return false;
    return Boolean(target.closest('[data-no-drag]'));
  }

  function isMouseTextTarget(target) {
    if (!target || typeof target.closest !== 'function') return false;
    return Boolean(
      target.closest(
        '.slides-track .slide-paragraph, .slides-track .slide-heading, .slides-track .slide-blockquote, .slides-track .slide-list, .slides-track .slide-figure figcaption, .slides-track .hero-excerpt, .slides-track .hero-hook, .slides-track .code-preview-box, .slides-track .handoff-copy, .slides-track .handoff-title, .slides-track .outtro-copy, .slides-track .outtro-title'
      )
    );
  }

  function getVerticalScroller(target) {
    if (!target || typeof target.closest !== 'function') return null;
    const scroller = target.closest('.river-timeline, .starter-follow-list, .blogroll-list');
    if (scroller && scroller.scrollHeight > scroller.clientHeight + 2) {
      return scroller;
    }
    return null;
  }

  function canScrollerMove(scroller, dy) {
    if (!scroller) return false;
    if (dy > 0) return scroller.scrollTop > 1; // pulling down -> scroll content up
    if (dy < 0) return scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 2; // pulling up -> scroll content down
    return false;
  }

  function resetDragStyles(stage) {
    if (stage) {
      stage.classList.remove('is-dragging');
      stage.style.transition = '';
      stage.style.transform = '';
    }
  }

  function suppressDragClick() {
    suppressClickUntil = performance.now() + 100;
    clearTimeout(suppressClickTimer);
    suppressClickTimer = setTimeout(() => {
      suppressClickUntil = 0;
    }, 120);
  }

  function onClickCapture(e) {
    if (performance.now() > suppressClickUntil) return;
    suppressClickUntil = 0;
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
  }

  function triggerBoundaryAction(kind) {
    const now = performance.now();
    if (now - boundaryHandledAt < 250) return;
    boundaryHandledAt = now;
    if (kind === 'past-end') {
      onSwipePastEnd?.();
    } else if (kind === 'before-start') {
      onSwipeRightAtStart?.();
    }
  }

  function onTouchStart(e) {
    if (!isStreamActive() || isModalOpen()) return;
    touchSwipeFallback = null;
    if (e.touches.length !== 1) {
      touchBoundaryState = null;
      touchAllowsNativeScroll = false;
      return;
    }
    const stage = getStageEl();
    if (!stage || !stage.contains(e.target)) {
      touchBoundaryState = null;
      touchAllowsNativeScroll = false;
      return;
    }
    touchAllowsNativeScroll = Boolean(
      e.target?.closest?.('.river-timeline, .starter-follow-list, .blogroll-list')
    );
    const track = getSlidesTrackEl?.();
    const touch = e.touches[0];
    touchBoundaryState = {
      startX: touch.clientX,
      startY: touch.clientY,
      startTime: performance.now(),
      startScrollLeft: track ? track.scrollLeft : 0,
      maxScrollLeft: track ? Math.max(0, track.scrollWidth - track.clientWidth) : 0,
      startedAtFirst: isAtFirstSlide(),
      startedAtLast: isAtLastSlide()
    };
  }

  function onTouchMove(e) {
    if (!touchBoundaryState || touchAllowsNativeScroll) return;
    if (!isStreamActive() || isModalOpen()) return;
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    const dx = touch.clientX - touchBoundaryState.startX;
    const dy = touch.clientY - touchBoundaryState.startY;
    // Prevent browser pull-to-refresh / rubber-banding on vertical card swipes.
    if (Math.abs(dy) > 6 && Math.abs(dy) > Math.abs(dx)) {
      e.preventDefault();
    }
  }

  function onTouchEnd(e) {
    touchAllowsNativeScroll = false;
    const fallback = touchSwipeFallback;
    touchSwipeFallback = null;
    const state = touchBoundaryState;
    touchBoundaryState = null;
    if (!isStreamActive() || isModalOpen()) return;
    const touch = e.changedTouches?.[0];
    if (!touch) return;

    if (state) {
      const dx = touch.clientX - state.startX;
      const dy = touch.clientY - state.startY;
      const dt = Math.max(1, performance.now() - state.startTime);
      const vx = Math.abs(dx) / dt;

      if (Math.abs(dx) > Math.abs(dy) * 1.15 && (Math.abs(dx) > 48 || vx > 0.38)) {
        const track = getSlidesTrackEl?.();
        const curScrollLeft = track ? track.scrollLeft : 0;
        if (dx > 0 && state.startedAtFirst && state.startScrollLeft <= 4 && curScrollLeft <= 4) {
          triggerBoundaryAction('before-start');
        } else if (
          dx < 0 &&
          state.startedAtLast &&
          state.startScrollLeft >= state.maxScrollLeft - 4 &&
          curScrollLeft >= state.maxScrollLeft - 4
        ) {
          triggerBoundaryAction('past-end');
        }
      }
    }

    if (!fallback) return;
    const track = getSlidesTrackEl?.() || fallback.track;
    if (!track || Math.abs(track.scrollLeft - fallback.startScrollLeft) >= 4) return;
    const dx = touch.clientX - fallback.startX;
    const dy = touch.clientY - fallback.startY;
    const dt = Math.max(1, performance.now() - fallback.startTime);
    const vx = Math.abs(dx) / dt;
    if (Math.abs(dy) > Math.abs(dx) * 1.15) return;
    if (Math.abs(dx) <= DRAG_THRESHOLD && vx <= 0.35) return;
    suppressDragClick();
    if (dx < 0) {
      if (isAtLastSlide()) triggerBoundaryAction('past-end');
      else onNextSlide();
    } else if (isAtFirstSlide()) {
      triggerBoundaryAction('before-start');
    } else {
      onPrevSlide();
    }
  }

  function onPointerDown(e) {
    if (!isStreamActive() || isModalOpen()) return;
    if (pointerState) return;
    if (e.button !== undefined && e.button !== 0) return;
    if (isNoDragTarget(e.target)) return;
    if (typeof window !== 'undefined' && window.getSelection && String(window.getSelection()).trim()) {
      return;
    }

    const stage = getStageEl();
    if (!stage || !stage.contains(e.target)) return;

    const pointerType = e.pointerType || 'mouse';
    // Mouse/pen drags over prose keep native text selection; touch and gutters/controls swipe.
    if (pointerType !== 'touch' && isMouseTextTarget(e.target)) return;

    clearTimeout(singleTapTimer);
    singleTapTimer = null;
    suppressClickUntil = 0;

    const track = getSlidesTrackEl?.();
    pointerState = {
      id: e.pointerId,
      pointerType,
      stage,
      slideBody: getSlideBodyEl(),
      track,
      startScrollLeft: track ? track.scrollLeft : 0,
      scroller: getVerticalScroller(e.target),
      startX: e.clientX,
      startY: e.clientY,
      startTime: performance.now(),
      axis: null,
      delegatedToNativeScroll: false,
      directTrackDrag: false,
      startedOnInteractive: isInteractiveTarget(e.target),
      target: e.target
    };
  }

  function onPointerMove(e) {
    if (!pointerState || e.pointerId !== pointerState.id) return;
    if (!isStreamActive() || isModalOpen()) {
      cancelPointer();
      return;
    }

    const dx = e.clientX - pointerState.startX;
    const dy = e.clientY - pointerState.startY;

    if (!pointerState.axis) {
      if (Math.hypot(dx, dy) <= DRAG_THRESHOLD) return;
      const axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';

      // Yield to native internal vertical scroll when the slide body can still scroll in this direction
      if (axis === 'y' && canScrollerMove(pointerState.scroller, dy)) {
        pointerState.delegatedToNativeScroll = true;
        pointerState.axis = 'y';
        return;
      }

      // Touch drags starting inside the slides-track use native pan-x/snap (header/folio use direct drag).
      const trackContainsTarget = Boolean(
        pointerState.track && pointerState.track.contains(pointerState.target)
      );
      if (
        axis === 'x' &&
        pointerState.pointerType === 'touch' &&
        pointerState.track &&
        trackContainsTarget
      ) {
        const atLeftEdge = dx > 0 && isAtFirstSlide();
        const atRightEdge = dx < 0 && isAtLastSlide();
        if (!atLeftEdge && !atRightEdge) {
          pointerState.delegatedToNativeScroll = true;
          pointerState.axis = 'x';
          touchSwipeFallback = {
            startX: pointerState.startX,
            startTime: pointerState.startTime,
            startScrollLeft: pointerState.startScrollLeft,
            track: pointerState.track
          };
          suppressDragClick();
          clearTimeout(singleTapTimer);
          singleTapTimer = null;
          return;
        }
      }

      if (axis === 'x' && pointerState.track) {
        pointerState.axis = 'x';
        pointerState.directTrackDrag = true;
        pointerState.axisStartLeft = pointerState.startScrollLeft;
        suppressDragClick();
        clearTimeout(singleTapTimer);
        singleTapTimer = null;
        pointerState.stage.classList.add('is-dragging');
        pointerState.track.style.scrollSnapType = 'none';
        pointerState.track.style.scrollBehavior = 'auto';
        pointerState.track.style.transition = 'none';
        if (e.cancelable) e.preventDefault();
        return;
      }

      pointerState.axis = axis;
      suppressDragClick();
      clearTimeout(singleTapTimer);
      singleTapTimer = null;
      pointerState.stage.classList.add('is-dragging');
      if (e.cancelable) e.preventDefault();
    }

    if (pointerState.delegatedToNativeScroll) return;

    if (pointerState.directTrackDrag && pointerState.track) {
      e.preventDefault();
      const maxScroll = Math.max(0, pointerState.track.scrollWidth - pointerState.track.clientWidth);
      const nextLeft = Math.max(0, Math.min(maxScroll, pointerState.startScrollLeft - dx));
      pointerState.track.scrollLeft = nextLeft;
      return;
    }

    if (pointerState.axis === 'y') {
      e.preventDefault();
      const atTopBound = dy > 0 && isAtFirstPost();
      const factor = atTopBound ? 0.14 : 0.5;
      const clampedY = Math.max(-110, Math.min(110, dy * factor));
      pointerState.stage.style.transition = 'none';
      pointerState.stage.style.transform = `translate3d(0, ${clampedY}px, 0)`;
    }
  }

  function resetTrackStyles(track) {
    if (!track) return;
    track.style.scrollSnapType = '';
    track.style.scrollBehavior = '';
    track.style.transition = '';
  }

  function cancelPointer() {
    if (!pointerState) return;
    const state = pointerState;
    pointerState = null;
    if (
      state.delegatedToNativeScroll &&
      state.axis === 'x' &&
      state.pointerType === 'touch'
    ) {
      touchSwipeFallback = {
        startX: state.startX,
        startTime: state.startTime,
        startScrollLeft: state.startScrollLeft,
        track: state.track
      };
    } else {
      touchSwipeFallback = null;
    }
    resetDragStyles(state.stage);
    resetTrackStyles(state.track);
  }

  function onPointerUp(e) {
    if (!pointerState || e.pointerId !== pointerState.id) return;
    const {
      stage,
      slideBody,
      track,
      startScrollLeft,
      startX,
      startY,
      startTime,
      axis,
      delegatedToNativeScroll,
      directTrackDrag,
      startedOnInteractive,
      target
    } = pointerState;
    pointerState = null;
    touchSwipeFallback = null;
    resetDragStyles(stage);

    if (!isStreamActive() || isModalOpen()) {
      resetTrackStyles(track);
      return;
    }
    // Re-arm click suppression at release: a slow drag can outlive the claim-time window.
    if (axis) suppressDragClick();
    if (directTrackDrag && track) {
      track.style.scrollSnapType = '';
      track.style.scrollBehavior = '';
      track.style.transition = '';
      const dx = e.clientX - startX;
      const dt = Math.max(1, performance.now() - startTime);
      const vx = Math.abs(dx) / dt;
      const width = Math.max(1, track.clientWidth);
      const maxIdx = Math.max(0, Math.round((track.scrollWidth - width) / width));
      const startIdx = Math.max(0, Math.min(maxIdx, Math.round(startScrollLeft / width)));
      // A drag moves at most one adjacent page, even when native scroll-follow
      // put the track past the half-width snap point mid-drag.
      if (dx < -DRAG_THRESHOLD || (dx < 0 && vx > 0.35)) {
        if (startIdx >= maxIdx) triggerBoundaryAction('past-end');
        else onSnapToSlide?.(startIdx + 1);
      } else if (dx > DRAG_THRESHOLD || (dx > 0 && vx > 0.35)) {
        if (startIdx <= 0) triggerBoundaryAction('before-start');
        else onSnapToSlide?.(startIdx - 1);
      } else if (typeof onSnapToSlide === 'function') {
        onSnapToSlide(startIdx);
      }
      return;
    }
    if (delegatedToNativeScroll) {
      // Fallback if synthetic touch pointer events did not actually scroll track
      const dx = e.clientX - startX;
      const dt = Math.max(1, performance.now() - startTime);
      if (axis === 'x' && track && Math.abs(track.scrollLeft - startScrollLeft) < 4) {
        const vx = Math.abs(dx) / dt;
        if (Math.abs(dx) > DRAG_THRESHOLD || vx > 0.35) {
          if (dx < 0) onNextSlide();
          else onPrevSlide();
        }
      }
      return;
    }

    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    const dt = Math.max(1, performance.now() - startTime);

    if (!axis) {
      if (startedOnInteractive) return;
      const tapSurface = track || slideBody;
      if (tapSurface && tapSurface.contains(target) && !isInteractiveTarget(target) && dt < 280) {
        const now = performance.now();
        const isDoubleTap =
          now - lastTapAt < 300 && Math.hypot(e.clientX - lastTapX, e.clientY - lastTapY) < 42;

        const rect = tapSurface.getBoundingClientRect();
        const relX = (e.clientX - rect.left) / Math.max(1, rect.width);
        const inCenter = relX > 0.18 && relX < 0.82;

        if (!inCenter) {
          if (relX <= 0.18 && !isAtFirstSlide()) {
            clearTimeout(singleTapTimer);
            singleTapTimer = null;
            onPrevSlide();
            return;
          }
          if (relX >= 0.82) {
            clearTimeout(singleTapTimer);
            singleTapTimer = null;
            onNextSlide();
            return;
          }
        }

        if (inCenter && isDoubleTap) {
          clearTimeout(singleTapTimer);
          singleTapTimer = null;
          lastTapAt = 0;
          onDoubleTapLike();
          return;
        }

        lastTapAt = now;
        lastTapX = e.clientX;
        lastTapY = e.clientY;
        if (inCenter) {
          clearTimeout(singleTapTimer);
          singleTapTimer = setTimeout(() => {
            singleTapTimer = null;
            if (isStreamActive() && !isModalOpen()) onOpenReader();
          }, 300);
        }
      }
      return;
    }

    if (axis === 'y') {
      const vy = Math.abs(dy) / dt;
      if (Math.abs(dy) > DRAG_THRESHOLD || vy > 0.35) {
        const enterY = Math.max(28, Math.min(110, Math.round(Math.abs(dy) * 0.5)));
        document.documentElement.style.setProperty('--post-enter-y', `${enterY}px`);
        if (dy < 0) onNextPost();
        else onPrevPost();
      }
    } else {
      const vx = Math.abs(dx) / dt;
      if (Math.abs(dx) > DRAG_THRESHOLD || vx > 0.35) {
        if (dx < 0) {
          if (isAtLastSlide()) triggerBoundaryAction('past-end');
          else onNextSlide();
        } else {
          if (isAtFirstSlide()) triggerBoundaryAction('before-start');
          else onPrevSlide();
        }
      }
    }
  }

  function resetWheelAccumulator() {
    wheelAccX = 0;
    wheelAccY = 0;
  }

  function onWheel(e) {
    if (!isStreamActive() || isModalOpen()) return;
    if (e.ctrlKey || e.metaKey) return;
    const stage = getStageEl();
    if (!stage) return;

    const scrollable = getVerticalScroller(e.target);
    if (scrollable) {
      const atTop = scrollable.scrollTop <= 0 && e.deltaY < 0;
      const atBottom =
        scrollable.scrollTop + scrollable.clientHeight >= scrollable.scrollHeight - 1 && e.deltaY > 0;
      if (!atTop && !atBottom) return;
    }

    e.preventDefault();

    clearTimeout(wheelUnlockTimer);
    wheelUnlockTimer = setTimeout(() => {
      wheelLocked = false;
    }, 220);
    clearTimeout(wheelAccTimer);
    wheelAccTimer = setTimeout(() => {
      resetWheelAccumulator();
    }, 180);

    if (wheelLocked) return;

    // Normalize line/page wheel deltas and accumulate small trackpad deltas.
    const unit =
      e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? Math.max(1, stage.clientHeight || 800) : 1;
    wheelAccX += (e.deltaX || 0) * unit;
    wheelAccY += (e.deltaY || 0) * unit;

    if (Math.abs(wheelAccY) >= 24 && Math.abs(wheelAccY) >= Math.abs(wheelAccX)) {
      const dy = wheelAccY;
      wheelLocked = true;
      resetWheelAccumulator();
      if (dy > 0) {
        if (isAtLastSlide()) onNextPost();
        else onNextSlide();
      } else if (isAtFirstSlide()) {
        onPrevPost();
      } else {
        onPrevSlide();
      }
    } else if (Math.abs(wheelAccX) >= 24 && Math.abs(wheelAccX) > Math.abs(wheelAccY)) {
      const dx = wheelAccX;
      wheelLocked = true;
      resetWheelAccumulator();
      if (dx > 0) {
        if (isAtLastSlide()) triggerBoundaryAction('past-end');
        else onNextSlide();
      } else {
        if (isAtFirstSlide()) triggerBoundaryAction('before-start');
        else onPrevSlide();
      }
    }
  }

  function onKeyDown(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target?.closest?.('[data-slide-rail]')) return;

    const textEntryTarget = e.target?.closest?.(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]'
    );
    if (textEntryTarget || e.target?.isContentEditable) {
      if (e.key === 'Escape' && isModalOpen()) {
        e.preventDefault();
        onCloseModal();
      }
      return;
    }
    const controlTarget = e.target?.closest?.('button, a, summary');
    if (controlTarget) {
      if (e.key === 'Escape' && isModalOpen()) {
        e.preventDefault();
        onCloseModal();
        return;
      }
      // Let native controls keep Enter/Space activation while stream keys still work.
      if (e.key === 'Enter' || e.key === ' ') return;
    }

    if (e.key === 'Escape') {
      if (isModalOpen()) {
        e.preventDefault();
        onCloseModal();
      }
      return;
    }

    if (!isStreamActive() || isModalOpen()) return;
    if (e.repeat && ['s', 'b', 'f', 'm', 't', 'd'].includes(e.key)) return;

    switch (e.key) {
      case 'ArrowDown':
      case 'j':
        e.preventDefault();
        onNextPost();
        break;
      case 'ArrowUp':
      case 'k':
        e.preventDefault();
        onPrevPost();
        break;
      case 'ArrowRight':
      case 'l':
        e.preventDefault();
        onNextSlide();
        break;
      case 'ArrowLeft':
      case 'h':
        e.preventDefault();
        onPrevSlide();
        break;
      case 'Enter':
        e.preventDefault();
        onOpenReader();
        break;
      case ' ':
        e.preventDefault();
        if (isAtLastSlide()) onNextPost();
        else onNextSlide();
        break;
      case 's':
        e.preventDefault();
        onToggleSave();
        break;
      case 'b':
      case 'f':
        e.preventDefault();
        onToggleLike();
        break;
      case 'm':
        e.preventDefault();
        onMuteBlog();
        break;
      case 't':
        e.preventDefault();
        onToggleTune();
        break;
      case 'd':
        e.preventDefault();
        onToggleTheme();
        break;
      default:
        break;
    }
  }

  document.addEventListener('touchstart', onTouchStart, { passive: true });
  document.addEventListener('touchmove', onTouchMove, { passive: false });
  document.addEventListener('touchend', onTouchEnd, { passive: true });
  document.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('pointermove', onPointerMove);
  document.addEventListener('pointerup', onPointerUp);
  document.addEventListener('pointercancel', cancelPointer);
  window.addEventListener('blur', cancelPointer);
  document.addEventListener('wheel', onWheel, { passive: false });
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('click', onClickCapture, true);

  return () => {
    clearTimeout(singleTapTimer);
    clearTimeout(wheelUnlockTimer);
    clearTimeout(wheelAccTimer);
    clearTimeout(suppressClickTimer);
    document.removeEventListener('touchstart', onTouchStart);
    document.removeEventListener('touchmove', onTouchMove);
    document.removeEventListener('touchend', onTouchEnd);
    document.removeEventListener('pointerdown', onPointerDown);
    document.removeEventListener('pointermove', onPointerMove);
    document.removeEventListener('pointerup', onPointerUp);
    document.removeEventListener('pointercancel', cancelPointer);
    window.removeEventListener('blur', cancelPointer);
    document.removeEventListener('wheel', onWheel);
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('click', onClickCapture, true);
  };
}
