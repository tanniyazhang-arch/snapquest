const video = document.querySelector("#video");
const canvas = document.querySelector("#canvas");
const countdownText = document.querySelector("#countdown");
const photoForm = document.querySelector("#photoForm");

let count = 3;
let photos = [];
let shot = 0;
let stream;

async function initCamera() {
  stream = await navigator.mediaDevices.getUserMedia({ video: true });
  video.srcObject = stream;
  // Mirror the video for a selfie feel
  video.style.transform = 'scaleX(-1)';
}

// Helper: wrap canvas.toBlob in a Promise so we can await it and avoid race conditions
function toBlobAsync(canvas, type = 'image/jpeg', quality = 0.95) {
  return new Promise((resolve) => {
    canvas.toBlob(blob => resolve(blob), type, quality);
  });
}

// Take a single photo and return a File object (awaitable)
async function takePhotoAsync() {
  const ctx = canvas.getContext("2d");
  // Ensure the canvas is clear and we draw the freshest video frame.
  // Wait one animation frame so the video element advances to the latest frame
  // (helps avoid capturing the same frame repeatedly on fast sequential captures).
  await new Promise(r => requestAnimationFrame(r));
  const cw = canvas.width;
  const ch = canvas.height;
  ctx.clearRect(0, 0, cw, ch);
  // If the video is mirrored for the user, draw a mirrored image to the canvas
  ctx.save();
  // flip horizontally
  ctx.scale(-1, 1);
  ctx.drawImage(video, -cw, 0, cw, ch);
  ctx.restore();
  const flashEl = document.getElementById("flash");
  if (flashEl) {
    flashEl.style.display = "block";
    setTimeout(() => { flashEl.style.display = "none"; }, 100);
  }

  const blob = await toBlobAsync(canvas, 'image/jpeg', 0.95);
  // Create a uniquely named file client-side; server will re-name safely on upload
  const filename = `photo-${Date.now()}-${Math.floor(Math.random()*10000)}.jpg`;
  return new File([blob], filename, { type: 'image/jpeg' });
}

function stopCamera() {
  if (stream && stream.getTracks) stream.getTracks().forEach(track => track.stop());
}

// Start the photo session: capture N photos sequentially with a visible countdown
async function startSession() {
  // Read expected number of shots from the form (provided by server)
  const totalInput = photoForm.querySelector('input[name="totalPhotos"]');
  const shots = totalInput ? parseInt(totalInput.value, 10) : 3;
  const countdownStart = 3;
  // Reset state for this run (important for retakes / repeated sessions on same page)
  photos = [];
  shot = 0;

  for (let s = 0; s < shots; s++) {
    // countdown from countdownStart to 0
    for (let c = countdownStart; c > 0; c--) {
      countdownText.textContent = c;
      // wait 1 second
      // eslint-disable-next-line no-await-in-loop
      await new Promise(r => setTimeout(r, 1000));
    }

    // show 0 briefly then capture
    countdownText.textContent = 0;
    // give the camera a tiny moment after showing 0 so the visual "shutter" matches
    // eslint-disable-next-line no-await-in-loop
    await new Promise(r => setTimeout(r, 80));
    // eslint-disable-next-line no-await-in-loop
    const file = await takePhotoAsync();
    photos.push(file);
    shot++;
  }

  // Done capturing
  stopCamera();
  submitPhotos();
}

function submitPhotos() {
  const formData = new FormData(photoForm);
  photos.forEach(p => formData.append("photos", p));

  // Use the form's action so we post to /savePhotos-classroom or /savePhotos-sas
  const action = (photoForm && photoForm.action) ? photoForm.action : '/savePhotos-classroom';

  fetch(action, { method: "POST", body: formData })
    .then(res => {
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('application/json')) return res.json();
      return res.text().then(txt => { throw new Error('Server returned non-JSON response: ' + txt.slice(0, 500)); });
    })
    .then(json => {
      if (json && json.redirect) {
        window.location.href = json.redirect;
      } else {
        // Fallback: go to adjust page (try classroom by default)
        window.location.href = '/adjust-classroom';
      }
    })
    .catch(err => {
      console.error('Error saving photos:', err);
      alert('Failed to save photos');
    });
}

window.onload = async () => {
  await initCamera();
  startSession();
};
