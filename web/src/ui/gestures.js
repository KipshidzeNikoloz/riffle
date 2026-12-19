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
  let pointerState = null;
  let touchBoundaryState = null;
  let touchAllowsNativeScroll = false;
  let lastTapAt = 0;
  let lastTapX = 0;
  let lastTapY = 0;
  let singleTapTimer = null;
  let wheelLocked = false;
  let wheelUnlockTimer = null;
  let boundaryHandledAt = 0;

  function isInteractiveTarget(target) {
    if (!target || typeof target.closest !== 'function') return false;
    return Boolean(
      target.closest(
        'button, a, input, textarea, select, label, summary, [contenteditable=""], [contenteditable="true"], [data-no-drag]'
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
    if (e.touches.length !== 1 || isInteractiveTarget(e.target)) {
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
    if (!touchBoundaryState) return;
    const state = touchBoundaryState;
    touchBoundaryState = null;
    if (!isStreamActive() || isModalOpen()) return;
    const touch = e.changedTouches?.[0];
    if (!touch) return;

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

  function onPointerDown(e) {
    if (!isStreamActive() || isModalOpen()) return;
    if (pointerState) return;
    if (e.button !== undefined && e.button !== 0) return;
    if (isInteractiveTarget(e.target)) {
      clearTimeout(singleTapTimer);
      singleTapTimer = null;
      return;
    }
    // Let an existing text selection be adjusted instead of starting a swipe.
    if (typeof window !== 'undefined' && window.getSelection && String(window.getSelection()).trim()) {
      return;
    }

    const stage = getStageEl();
    if (!stage || !stage.contains(e.target)) return;

    clearTimeout(singleTapTimer);
    singleTapTimer = null;

    const track = getSlidesTrackEl?.();
    pointerState = {
      id: e.pointerId,
      pointerType: e.pointerType || 'mouse',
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
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      const axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';

      // Yield to native internal vertical scroll when the slide body can still scroll in this direction
      if (axis === 'y' && canScrollerMove(pointerState.scroller, dy)) {
        pointerState.delegatedToNativeScroll = true;
        pointerState.axis = 'y';
        return;
      }

      // Yield horizontal touch drags inside slides-track to 60fps CSS scroll-snap (unless at outer edge)
      if (axis === 'x' && pointerState.pointerType === 'touch' && pointerState.track) {
        const atLeftEdge = dx > 0 && isAtFirstSlide();
        const atRightEdge = dx < 0 && isAtLastSlide();
        if (!atLeftEdge && !atRightEdge) {
          pointerState.delegatedToNativeScroll = true;
          pointerState.axis = 'x';
          return;
        }
      }

      // Mouse/pen horizontal drag gets direct scroll-follow feedback.
      if (axis === 'x' && pointerState.pointerType !== 'touch' && pointerState.track) {
        pointerState.axis = 'x';
        pointerState.directTrackDrag = true;
        pointerState.axisStartLeft = pointerState.startScrollLeft;
        clearTimeout(singleTapTimer);
        singleTapTimer = null;
        pointerState.stage.classList.add('is-dragging');
        pointerState.track.style.scrollSnapType = 'none';
        pointerState.track.style.scrollBehavior = 'auto';
        pointerState.track.style.transition = 'none';
        return;
      }

      pointerState.axis = axis;
      clearTimeout(singleTapTimer);
      singleTapTimer = null;
      pointerState.stage.classList.add('is-dragging');
    }

    if (pointerState.delegatedToNativeScroll) return;

    if (pointerState.directTrackDrag && pointerState.track) {
      const maxScroll = Math.max(0, pointerState.track.scrollWidth - pointerState.track.clientWidth);
      const nextLeft = Math.max(0, Math.min(maxScroll, pointerState.startScrollLeft - dx));
      pointerState.track.scrollLeft = nextLeft;
      return;
    }

    if (pointerState.axis === 'y') {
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
    const { stage, track } = pointerState;
    pointerState = null;
    resetDragStyles(stage);
    resetTrackStyles(track);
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
      target
    } = pointerState;
    pointerState = null;
    resetDragStyles(stage);

    if (!isStreamActive() || isModalOpen()) return;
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
      if (dx < -48 || (dx < 0 && vx > 0.35)) {
        if (startIdx >= maxIdx) triggerBoundaryAction('past-end');
        else onSnapToSlide?.(startIdx + 1);
      } else if (dx > 48 || (dx > 0 && vx > 0.35)) {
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
        if (Math.abs(dx) > 48 || vx > 0.35) {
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
      if (Math.abs(dy) > 48 || vy > 0.35) {
        const enterY = Math.max(28, Math.min(110, Math.round(Math.abs(dy) * 0.5)));
        document.documentElement.style.setProperty('--post-enter-y', `${enterY}px`);
        if (dy < 0) onNextPost();
        else onPrevPost();
      }
    } else {
      const vx = Math.abs(dx) / dt;
      if (Math.abs(dx) > 48 || vx > 0.35) {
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
    }, 180);

    if (wheelLocked) return;

    if (Math.abs(e.deltaY) >= 24 && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
      wheelLocked = true;
      if (e.deltaY > 0) {
        if (isAtLastSlide()) onNextPost();
        else onNextSlide();
      } else if (isAtFirstSlide()) {
        onPrevPost();
      } else {
        onPrevSlide();
      }
    } else if (Math.abs(e.deltaX) >= 24 && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      wheelLocked = true;
      if (e.deltaX > 0) {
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

  return () => {
    clearTimeout(singleTapTimer);
    clearTimeout(wheelUnlockTimer);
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
  };
}
