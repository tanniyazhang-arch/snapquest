class PhotoAdjuster {
    constructor(imageElement, containerId) {
        this.image = imageElement;
        this.container = document.getElementById(containerId);
        this.isDragging = false;
        this.isResizing = false;
        this.currentX = 0;
        this.currentY = 0;
        this.initialX = 0;
        this.initialY = 0;
        this.xOffset = 0;
        this.yOffset = 0;
        this.scale = 1;
        this.rotation = 0;
        this.setupImage();
    }

    setupImage() {
        // Create wrapper for the image
        this.wrapper = document.createElement('div');
        this.wrapper.className = 'photo-wrapper';
        this.wrapper.style.position = 'relative';
        this.wrapper.style.display = 'inline-block';

        // Setup image
    this.image.style.transform = `scale(${this.scale}) rotate(${this.rotation}deg)`;
    // ensure transform origin center for consistent rotation/scaling
    this.image.style.transformOrigin = 'center center';
        this.image.style.cursor = 'move';
        this.wrapper.appendChild(this.image);

        // Add resize handles
        const handles = ['nw', 'ne', 'sw', 'se'];
        handles.forEach(position => {
            const handle = document.createElement('div');
            handle.className = `resize-handle ${position}`;
            handle.style.position = 'absolute';
            handle.style.width = '10px';
            handle.style.height = '10px';
            handle.style.background = 'white';
            handle.style.border = '1px solid #666';
            handle.style.borderRadius = '50%';
            handle.style.cursor = `${position}-resize`;
            
            // Position handles
            if (position.includes('n')) handle.style.top = '-5px';
            if (position.includes('s')) handle.style.bottom = '-5px';
            if (position.includes('w')) handle.style.left = '-5px';
            if (position.includes('e')) handle.style.right = '-5px';

            this.wrapper.appendChild(handle);
        });

        // Add rotation handle
        const rotateHandle = document.createElement('div');
        rotateHandle.className = 'rotate-handle';
        rotateHandle.style.position = 'absolute';
        rotateHandle.style.top = '90px';
        rotateHandle.style.left = '50%';
        rotateHandle.style.transform = 'translateX(-50%)';
        rotateHandle.style.width = '20px';
        rotateHandle.style.height = '20px';
        rotateHandle.style.background = 'white';
        rotateHandle.style.border = '1px solid #666';
        rotateHandle.style.borderRadius = '50%';
        rotateHandle.style.cursor = 'grab';
        this.wrapper.appendChild(rotateHandle);

        this.container.appendChild(this.wrapper);
        this.attachEventListeners();
    }

    attachEventListeners() {
        try {
            // Use pointer events (works for mouse + touch) for better reliability
            this.image.addEventListener('pointerdown', e => this.startDragging(e));
            // pointermove on window to ensure movements outside wrapper are captured
            window.addEventListener('pointermove', e => this.drag(e));
            window.addEventListener('pointerup', () => this.stopDragging());
            window.addEventListener('pointercancel', () => this.stopDragging());
        } catch (err) {
            console.warn('Failed to attach pointer listeners', err);
        }

        // Handle resize events (scope to this wrapper)
        const handles = this.wrapper.querySelectorAll('.resize-handle');
        handles.forEach(handle => {
            handle.addEventListener('pointerdown', e => {
                e.preventDefault();
                e.stopPropagation();
                this.isResizing = true;
                this.initialX = e.clientX;
                this.initialY = e.clientY;
                this.initialScale = this.scale;
            });
        });

        // Handle rotation events (scope to this wrapper)
        const rotateHandle = this.wrapper.querySelector('.rotate-handle');
        if (rotateHandle) {
                        rotateHandle.addEventListener('pointerdown', e => {
                                e.preventDefault();
                                e.stopPropagation();
                                this.isRotating = true;
                                this.initialRotation = this.rotation;
                                // compute center relative to viewport
                                const rect = this.wrapper.getBoundingClientRect();
                                this.centerX = rect.left + rect.width / 2;
                                this.centerY = rect.top + rect.height / 2;
                                // store starting angle
                                this.startAngle = Math.atan2(e.clientY - this.centerY, e.clientX - this.centerX) * 180 / Math.PI;

                                console.log('rotate start for container', this.container && this.container.id, 'initialRotation=', this.initialRotation);

                                // Use pointermove on window for continuous rotation
                                const rotateMove = (ev) => {
                                    if (!this.isRotating) return;
                                    const currentAngle = Math.atan2(ev.clientY - this.centerY, ev.clientX - this.centerX) * 180 / Math.PI;
                                    const delta = currentAngle - this.startAngle;
                                    this.rotation = this.initialRotation + delta;
                                    this.updateTransform();
                                };

                                const rotateUp = () => {
                                    this.isRotating = false;
                                    window.removeEventListener('pointermove', rotateMove);
                                    window.removeEventListener('pointerup', rotateUp);
                                    window.removeEventListener('pointercancel', rotateUp);
                                };

                                window.addEventListener('pointermove', rotateMove);
                                window.addEventListener('pointerup', rotateUp);
                                window.addEventListener('pointercancel', rotateUp);
                        });
        }
    }

    startDragging(e) {
        this.isDragging = true;
        this.initialX = e.clientX - this.xOffset;
        this.initialY = e.clientY - this.yOffset;
    }

    drag(e) {
        if (this.isDragging) {
            e.preventDefault();
            this.currentX = e.clientX - this.initialX;
            this.currentY = e.clientY - this.initialY;
            this.xOffset = this.currentX;
            this.yOffset = this.currentY;
            this.image.style.transform = 
                `translate(${this.currentX}px, ${this.currentY}px) scale(${this.scale}) rotate(${this.rotation}deg)`;
        } else if (this.isResizing) {
            e.preventDefault();
            const dx = e.clientX - this.initialX;
            const dy = e.clientY - this.initialY;
            const changeRatio = 1 + Math.max(dx, dy) / 200;
            this.scale = Math.max(0.5, Math.min(3, this.initialScale * changeRatio));
            this.updateTransform();
        } else if (this.isRotating) {
            e.preventDefault();
            // compute current angle and delta from startAngle
            const currentAngle = Math.atan2(e.clientY - this.centerY, e.clientX - this.centerX) * 180 / Math.PI;
            const delta = currentAngle - this.startAngle;
            this.rotation = this.initialRotation + delta;
            this.updateTransform();
        }
    }

    stopDragging() {
        this.isDragging = false;
        this.isResizing = false;
        this.isRotating = false;
    }

    updateTransform() {
        this.image.style.transform = 
            `translate(${this.currentX}px, ${this.currentY}px) scale(${this.scale}) rotate(${this.rotation}deg)`;
    }

    // Get the final adjusted image
    async getAdjustedImage() {
        // Export exactly what is visible inside the wrapper (the preview area).
        // Create a canvas that matches the wrapper's displayed size (CSS pixels) and draw the transformed image
        // at the same position/rotation/scale so the saved image matches the preview.
        const dpr = window.devicePixelRatio || 1;
        const wrapperRect = this.wrapper.getBoundingClientRect();
        const wrapperW = wrapperRect.width;
        const wrapperH = wrapperRect.height;

        const canvas = document.createElement('canvas');
        canvas.width = Math.round(wrapperW * dpr);
        canvas.height = Math.round(wrapperH * dpr);
        const ctx = canvas.getContext('2d');
        // Scale drawing to device pixels to keep output sharp
        ctx.scale(dpr, dpr);

        // Determine draw width/height of the image in CSS pixels after scaling
        const naturalW = this.image.naturalWidth;
        const naturalH = this.image.naturalHeight;
        const drawW = naturalW * this.scale * ( (this.image.width || this.image.getBoundingClientRect().width) / naturalW );
        const drawH = naturalH * this.scale * ( (this.image.height || this.image.getBoundingClientRect().height) / naturalH );

        // Compute center point inside wrapper (CSS pixels) where image center should be drawn
        const centerX = wrapperW / 2 + (this.currentX || 0);
        const centerY = wrapperH / 2 + (this.currentY || 0);

        ctx.save();
        // Move to center point and apply rotation
        ctx.translate(centerX, centerY);
        ctx.rotate((this.rotation || 0) * Math.PI / 180);
        // Draw the image centered at this point. drawImage will scale the image to drawW/drawH CSS pixels
        ctx.drawImage(this.image, -drawW / 2, -drawH / 2, drawW, drawH);
        ctx.restore();

        return new Promise(resolve => {
            canvas.toBlob(blob => resolve(blob), 'image/jpeg', 0.95);
        });
    }
}

// Export for use in other files
window.PhotoAdjuster = PhotoAdjuster;