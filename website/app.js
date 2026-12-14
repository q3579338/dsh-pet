'use strict';
const $ = (s) => document.querySelector(s);
const only = (list, current) => list.forEach((el) => el.setAttribute('aria-pressed', String(el === current)));
const looks = [...document.querySelectorAll('[data-style]')];
const stage = $('#look');
let pick = looks.findIndex((b) => b.getAttribute('aria-pressed') === 'true');
function changeLook(n) {
  pick = (n + looks.length) % looks.length;
  const chosen = looks[pick];
  only(looks, chosen);
  stage.src = chosen.querySelector('img').src;
  stage.alt = '穿着' + chosen.dataset.name + '的大肥鱼';
  $('#suit').textContent = chosen.dataset.name;
  $('#greeting').textContent = chosen.dataset.greeting;
  $('#dress').dataset.outfit = chosen.dataset.style;
}
looks.forEach((button, index) => button.addEventListener('click', () => changeLook(index)));
$('#next').onclick = $('#nextLook').onclick = () => changeLook(pick + 1);
$('#prevLook').onclick = () => changeLook(pick - 1);
$('.choose').addEventListener('keydown', (event) => {
  const step = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[event.key];
  if (!step) return;
  event.preventDefault();
  changeLook(pick + step);
  looks[pick].focus({ preventScroll: true });
});

const clips = [...document.querySelectorAll('.lines button')];
const clip = $('#clip');
const toggle = $('#pause');
const alternate = $('#alternate');
let selected = clips[0];
let userPaused = matchMedia('(prefers-reduced-motion: reduce)').matches;
let visible = false;
let fallback =
  !clip.canPlayType('video/webm; codecs="vp9"') ||
  /Apple/.test(navigator.vendor) ||
  /iPad|iPhone/.test(navigator.userAgent);
let requestId = 0;
clip.muted = true;

function displayFrame() {
  const id = ++requestId;
  const running = visible && !document.hidden && !userPaused;
  toggle.textContent = userPaused ? '播放' : fallback ? '停止' : '暂停';
  clip.hidden = fallback;
  alternate.hidden = !fallback;
  const label = selected.dataset.look + '，' + selected.dataset.action;
  if (fallback) {
    clip.pause();
    alternate.alt = label;
    alternate.classList.toggle('poster', !running);
    const poster = looks[clips.indexOf(selected)].querySelector('img').src;
    const image = running ? selected.dataset.file : poster;
    if (alternate.getAttribute('src') !== image) alternate.src = image;
    return;
  }
  clip.setAttribute('aria-label', label);
  if (visible && clip.getAttribute('src') !== selected.dataset.video) {
    clip.src = selected.dataset.video;
    clip.preload = 'auto';
    clip.load();
  }
  if (!running) return clip.pause();
  clip.play().catch((error) => {
    if (id !== requestId || error.name === 'AbortError') return;
    if (error.name === 'NotAllowedError') userPaused = true;
    else fallback = true;
    displayFrame();
  });
}
toggle.onclick = () => {
  userPaused = !userPaused;
  displayFrame();
};
clip.addEventListener('error', () => {
  fallback = true;
  displayFrame();
});
alternate.addEventListener('error', () => {
  $('#reply').textContent = '片段没加载好，点台词重试吧。';
  toggle.disabled = true;
});
document.addEventListener('visibilitychange', displayFrame);
if ('IntersectionObserver' in window) {
  new IntersectionObserver(
    ([entry]) => {
      visible = entry.isIntersecting;
      displayFrame();
    },
    { rootMargin: '50px' },
  ).observe($('.wall'));
} else visible = true;
displayFrame();
clips.forEach((button) =>
  button.addEventListener('click', () => {
    if (button === selected && !fallback && clip.readyState) clip.currentTime = 0;
    selected = button;
    only(clips, button);
    const { action, look, reply } = button.dataset;
    $('#actionName').textContent = look + ' · ' + action;
    $('#reply').textContent = reply;
    toggle.disabled = false;
    userPaused = false;
    displayFrame();
  }),
);
