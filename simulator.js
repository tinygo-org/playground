// This file emulates a hardware board with an MCU and a set of external
// devices (LEDs etc.).

export { Simulator, upgradeOldState };

// The number of CSS pixels in a CSS millimeter. Yes, this is a constant,
// defined by the CSS specification. This doesn't correspond exactly to
// real-world pixels and millimeters, but millimeters should be pretty close.
// For more information:
// https://developer.mozilla.org/en-US/docs/Learn/CSS/Building_blocks/Values_and_units
const pixelsPerMillimeter = 96 / 25.4;

const inputCompileDelay = 1000;

// All the features supported in the 'features' config key.
const allFeatures = ['zoom', 'pan'];

// Encapsulate a single simulator HTML node. Handles starting/stopping the
// worker, refresh the schematic as needed, etc.
class Simulator {
  constructor(config) {
    // Store configuration.
    this.root = config.root;
    this.editor = config.editor;
    this.firmwareButton = config.firmwareButton;
    this.baseURL = config.baseURL || document.baseURI;
    this.apiURL = config.apiURL;
    this.features = new Set(config.features || allFeatures);
    this.schematicURL = config.schematicURL || new URL('./worker/webworker.js', this.baseURL);
    this.runnerURL = config.runnerURL || new URL('./worker/runner.js', this.baseURL);
    this.saveState = config.saveState || (() => {});

    // Initialize member variables.
    this.worker = null;
    this.workerUpdate = null;
    this._schematicRect = null;

    // Initialize root element.
    this.schematicElement = this.root.querySelector('.schematic');
    this.schematicWrapperElement = this.root.querySelector('.schematic-wrapper');
    this.tooltip = new Tooltip(this.root.querySelector('.schematic-tooltip'), this);
    this.#setupRoot();
    this.schematicEditor = new SchematicEditor(this);

    // Listen to changes from editor.
    if (this.editor) {
      this.#setupEditor();
    }

    // Make sure the 'download firmware' button works.
    if (this.firmwareButton) {
      this.firmwareButton.addEventListener('click', (e) => this.#flashFirmware(e));
    }

    // Start loading the parts panel (without blocking further initialization).
    this.#loadPartsPanel();
  }

  // Set the project state. This must be done at load, and when the schematic is
  // switched for another. It does _not_ need to happen on each input: that's
  // something the simulator already takes care of.
  async setState(state) {
    // Don't allow downloading the firmware while switching the state out.
    if (this.firmwareButton) {
      this.firmwareButton.disabled = true;
    }

    upgradeOldState(state);

    // Redraw the schematic SVG.
    try {
      await this.refresh(state);
    } catch (e) {
      // Something went wrong. Instead of an endless "Restarting simulation..."
      // message, show it as an error.
      // This can happen for example when one of the SVGs cannot be loaded.
      console.error(e);
      this.terminal.appendError(`failed to refresh schematic: ${e}`);
      return;
    }

    // Start first compile.
    if (this.apiURL) {
      // Run the code in a web worker.
      this.#runWithAPI();
    }
  }

  // Return getBoundingClientRect for schematicElement. The value is cached and
  // cleared when scrolling (to make sure it is always up-to-date).
  get schematicRect() {
    if (this._schematicRect === null) {
      this._schematicRect = this.schematicElement.getBoundingClientRect();
    }
    return this._schematicRect;
  }

  // Configure the editor to listen to modifications.
  #setupEditor() {
    // Compile the code after a certain delay of inactivity.
    let inputCompileTimeout = null;
    this.editor.setModifyCallback(() => {
      // This callback is called with every input.
      if (inputCompileTimeout !== null) {
        clearTimeout(inputCompileTimeout);
      }
      inputCompileTimeout = setTimeout(async () => {
        inputCompileTimeout = null;
        this.schematic.state.code = this.editor.text();
        this.saveState();
        await this.refresh();
        this.#runWithAPI();
      }, inputCompileDelay);
    });
  }

  // Start a firmware file download. This can be used for drag-and-drop
  // programming supported by many modern development boards.
  #flashFirmware(e) {
    e.preventDefault();

    // Create a hidden form with the correct values that sends back the file with
    // the correct headers to make this a download:
    //     Content-Disposition: attachment; filename=firmware.hex
    let form = document.createElement('form');
    form.setAttribute('method', 'POST');
    form.setAttribute('action', `${this.apiURL}/compile?target=${this.schematic.parts.get('main').config.name}&format=${this.schematic.parts.get('main').config.firmwareFormat}`);
    form.classList.add('d-none');
    let input = document.createElement('input');
    input.setAttribute('type', 'hidden');
    input.setAttribute('name', 'code');
    input.value = this.editor.text();
    form.appendChild(input);
    document.body.appendChild(form);
    form.submit();
    form.remove();
  }

  // Initialize this simulator by setting up events etc.
  #setupRoot() {
    this.root.querySelector('.schematic-button-pause').addEventListener('click', e => {
      e.target.disabled = true; // disable until there's a reply from the worker
      e.stopPropagation();
      this.worker.postMessage({
        type: 'playpause',
      });
    });

    // Listen for keyboard events, to simulate button presses.
    this.schematicElement.addEventListener('keydown', e => {
      this.schematic.handleKey(e, true);
    });
    this.schematicElement.addEventListener('keyup', e => {
      this.schematic.handleKey(e, false);
    });
    this.schematicElement.addEventListener('blur', e => {
      // Lost focus, so un-press all pressed keys.
      this.schematic.handleBlur();
    })

    this.terminal = new Terminal(this.root.querySelector('.terminal'));

    // Switch active panel tab on click of a tab title.
    // This is only for the vscode theme.
    let tabs = this.root.querySelectorAll('.panels > .tabbar > .tab');
    for (let i=0; i<tabs.length; i++) {
      let tab = tabs[i];
      let panel = this.root.querySelectorAll('.panels > .tabcontent')[i];
      tab.addEventListener('click', e => {
        // Update active tab.
        let tabbar = tab.parentNode;
        tabbar.querySelector(':scope > .tab.active').classList.remove('active');
        tab.classList.add('active');

        // Update active tab content.
        let parent = tabbar.parentNode;
        parent.querySelector(':scope > .tabcontent.active').classList.remove('active');
        panel.classList.add('active');
      });
    }

    window.addEventListener('load', () => this.fixPartsLocation());
    window.addEventListener('resize', () => this.fixPartsLocation());
    window.addEventListener('scroll', () => {
      // Note: this is a passive event so that it won't reduce scrolling
      // performance.
      this._schematicRect = null;
    }, {passive: true});

    // Track whether the power tab is visible.
    // This is to avoid updating it continuously if not needed.
    (new IntersectionObserver((entries) => {
      this.powerTabVisible = entries[0].isIntersecting;
      if (this.worker) {
        this.worker.postMessage({
          type: 'powerTabVisible',
          visible: this.powerTabVisible,
        });
      }
    })).observe(this.root.querySelector('.panel-power .power-table'));
  }

  // Initialize the parts panel at the bottom, from where new parts can be
  // added.
  async #loadPartsPanel() {
    let panel = this.root.querySelector('.panel-add .content');
    let partsURI = new URL('parts/parts.json', this.baseURL)
    let response = await fetch(partsURI);
    let json = await response.json();
    panel.innerHTML = '';
    for (let part of json.parts) {
      let config = {};
      // Show small image of the part.
      let image = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      image.setAttribute('width', '10mm');
      image.setAttribute('height', '10mm');
      image.classList.add('part-image');
      panel.appendChild(image);
      let svgPromise = loadSVG(new URL(part.config.svg, this.baseURL))
      svgPromise.then((svg) => {
        // If needed, shrink the image to fit the available space.
        let width = svg.getAttribute('width').replace('mm', '');
        let height = svg.getAttribute('height').replace('mm', '');
        let wrapper = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        wrapper.style.transform = `scale(min(1, min(calc(10 / ${width}), calc(10 / ${height}))))`;
        wrapper.appendChild(svg);
        image.appendChild(wrapper);
        applyOptions();
      });

      // Make sure the image looks as specified in the options (changeable via
      // dropdowns).
      let applyOptions = () => {
        if (config.color) {
          let color = 'rgb(' + config.color[0] + ',' + config.color[1] + ',' + config.color[2] + ')';
          image.style.setProperty('--plastic', color);
          image.style.setProperty('--shadow', color);
        }
      };

      // Part title.
      let titleDiv = document.createElement('div');
      titleDiv.textContent = part.config.humanName;
      panel.appendChild(titleDiv);

      // Options, such as color.
      let optionsDiv = document.createElement('div');
      for (let [optionKey, optionValues] of Object.entries(part.options || {})) {
        let select = this.root.querySelector('.templates > .panel-add-select').cloneNode(true);
        for (let [name, value] of Object.entries(optionValues)) {
          if (!(optionKey in config)) {
            // First option, add it to the config object as default.
            config[optionKey] = value;
          }
          let option = document.createElement('option');
          option.textContent = name;
          option.value = JSON.stringify(value);
          select.appendChild(option);
        }
        select.addEventListener('change', e => {
          let value = JSON.parse(e.target.value);
          config[optionKey] = value;
          applyOptions();
        });
        optionsDiv.appendChild(select);
      }
      panel.appendChild(optionsDiv);

      // Button to add the part to the schematic.
      let buttonDiv = document.createElement('div');
      let button = this.root.querySelector('.templates > .panel-add-button').cloneNode(true);
      buttonDiv.appendChild(button);
      panel.appendChild(buttonDiv);

      // Start adding a part to the schematic when clicking the button.
      button.addEventListener('click', async e => {
        // Add the part to the UI schematic - but don't really make it part of the
        // running circuit yet. Imagine picking up a part and hovering just above
        // where you want to put it down.
        this.root.classList.add('adding-part');
        let id = Math.random().toString(36).slice(2);
        let data = {
          id: id,
          x: e.pageX - this.schematicRect.width/2 - this.schematicRect.x,
          y: e.pageY - this.schematicRect.height/2 - this.schematicRect.y,
        };
        if (part.location) {
          data.location = part.location;
        } else {
          data.config = Object.assign({}, part.config, config);
        }
        newPart = await Part.load(data, this.schematic);
        this.schematic.addPart(newPart);

        // Truly add the part to the circuit when clicking on it.
        let onclick = e => {
          let [parts, wires] = newPart.workerConfigRecursive();
          this.worker.postMessage({
            type: 'add',
            parts: parts,
            wires: wires,
          });
          newPart.rootElement.removeEventListener('click', onclick);
          this.schematicEditor.select(newPart);
          newPart = null;
          this.root.classList.remove('adding-part');
          this.schematic.state.parts.push(data);
          this.saveState();
        };
        newPart.rootElement.addEventListener('click', onclick);
      });
    }
  }

  // Work around a rendering bug in Firefox. Without it, parts of the SVG might
  // disappear. It is caused by "transform: translate(50%, 50%)".
  // It might be possible to remove this code once this bug is fixed.
  // https://bugzilla.mozilla.org/show_bug.cgi?id=1747238
  fixPartsLocation() {
    this._schematicRect = this.schematicElement.getBoundingClientRect();
    this.schematicWrapperElement.style.transform = `translate(${this.schematicRect.width/2}px, ${this.schematicRect.height/2}px)`;
  }

  #stopWorker() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
      if (this.workerUpdate !== null) {
        cancelAnimationFrame(this.workerUpdate);
        this.workerUpdate = null;
      }
    }
  }

  // Refresh simulator. This needs to be called before calling run().
  // It also needs to be called before running new code (by calling run()
  // again).
  // The newState paramter can be provided if the board/schematic will change in
  // the next run.
  async refresh(newState) {
    // Kill previous worker, if it is running.
    this.#stopWorker();

    // If there was a new state (for example, when switching to a different
    // board), restart the Schematic.
    if (newState) {
      upgradeOldState(newState);
      this.schematic = new Schematic(this, this.root, newState);
    }

    // Redraw screen.
    this.schematic.root.classList.add('compiling');
    this.terminal.clear('Restarting simulation...');
    await this.schematic.refresh();

    // Only set the firmware button as enabled when supported by the main part.
    if (this.firmwareButton) {
      this.firmwareButton.disabled = this.schematic.parts.get('main').config.firmwareFormat === undefined;
    }

    // Start new worker.
    this.worker = new Worker(this.schematicURL);
    this.worker.onmessage = (e) => {
      this.#workerMessage(e.target, e.data);
    };
  }

  #runWithAPI() {
    let compiler = this.schematic.state.compiler || 'tinygo'; // fallback to tinygo
    let page = document.location.origin + document.location.pathname;
    if (document.location.pathname.startsWith('/play/s/')) {
      // Strip the 'share' location from the URL to be tracked.
      page = document.location.origin + '/play/';
    }
    this.run({
      url: `${this.apiURL}/compile?compiler=${compiler}&format=wasi&target=${this.schematic.parts.get('main').config.name}`,
      method: 'POST',
      body: this.editor.text(),
      headers: {
        // Some tracking information, to know how often a given playground page
        // is loaded and how often it is being used (modified).
        'TinyGo-Page': page,
        'TinyGo-Modified': this.editor.textModified,
      },
    });
  }

  // Run a new binary. The `refresh` method must have been called before to stop
  // the previous run.
  // The binary can either be a Uint8Array or an object with parameters 'url',
  // 'method' and 'body' that can be used in a fetch() call.
  run(binary) {
    this.worker.postMessage({
      type: 'start',
      config: this.schematic.configForWorker(),
      binary: binary,
      runnerURL: this.runnerURL.toString(),
      powerTabVisible: this.powerTabVisible,
    });
  }

  // Show a compiler error. This can be called instead of run() to show the
  // compiler error in the output view.
  showCompilerError(msg) {
    this.terminal.appendError(msg);
  }

  #workerMessage(worker, msg) {
    // Perhaps this worker exited and had some queued messages?
    if (worker !== this.worker) {
      return;
    }

    if (msg.type === 'connections') {
      this.schematic.updateConnections(msg.pinLists);
    } else if (msg.type === 'properties') {
      // Set properties in the properties panel at the bottom.
      this.schematic.setProperties(msg.properties);
    } else if (msg.type === 'power') {
      // Set power consumption in the panel at the bottom.
      this.schematic.setPower(msg.powerTree);
    } else if (msg.type === 'compiling') {
      // POST request has been sent, waiting for compilation to finish.
      this.terminal.clear('Compiling...');
    } else if (msg.type == 'loading') {
      // Code has started loading in the worker.
      this.terminal.clear('Loading...');
      // Request an update.
      worker.postMessage({
          type: 'getUpdate',
      });
      // Clear diagnostics left over from a previous compile.
      if (this.editor) {
        this.editor.setDiagnostics([]);
      }
    } else if (msg.type === 'started') {
      // WebAssembly code was loaded and will start now.
      this.schematic.root.classList.remove('compiling');
      this.terminal.clear('Running...');
    } else if (msg.type === 'exited') {
      // Signal to the user that the program has exited.
      let text = 'Exited';
      if (msg.exitCode) {
        text = `Exited (exitcode: ${msg.exitCode})`;
      }
      this.terminal.appendMessage(text);
    } else if (msg.type == 'notifyUpdate') {
      // The web worker is signalling that there are updates.
      // It won't repeat this message until the updates have been read using
      // getUpdate.
      // Request the updates in a requestAnimationFrame: this makes sure
      // updates are only pushed when needed.
      this.workerUpdate = requestAnimationFrame(() => {
        this.workerUpdate = null;
        // Now request these updates.
        worker.postMessage({
          type: 'getUpdate',
        });
      });
    } else if (msg.type == 'update') {
      // Received updates (such as LED state changes) from the web worker after
      // a getUpdate message.
      // Update the UI with the new state.
      this.schematic.update(msg.updates);
    } else if (msg.type === 'powerUpdates') {
      for (let [id, update] of Object.entries(msg.updates)) {
        this.schematic.updatePower(id, update);
      }
    } else if (msg.type === 'speed') {
      // Change speed, also used to pause the worker.
      this.schematic.setSpeed(msg.speed);
    } else if (msg.type == 'error') {
      // There was an error. Terminate the worker, it has no more work to do.
      this.#stopWorker();
      let [output, diagnostics] = parseCompilerErrors(msg.message);
      this.terminal.appendError(output);
      if (msg.source === 'compiler') {
        if (this.editor) {
          this.editor.setDiagnostics(diagnostics);
        }
      }
    } else if (msg.type === 'stdout') {
      this.terminal.write(msg.data);
    } else {
      console.warn('unknown worker message:', msg.type, msg);
    }
  }

  // Share the code in the editor. Returns the share ID, which can be used as
  // part of a URL.
  async share() {
    // Get the current state.
    this.schematic.state.code = this.editor.text();
    this.saveState();

    // Save this snippet.
    let response = await fetch(`${this.apiURL}/share`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(this.schematic.state),
    });
    let data = await response.json();

    // The caller can decide what to do with this, like updating the current URL
    // or open tinygo.org/play/s/<id>
    return data.id;
  }
}

// Map from SVG elements to the Part, Pin, or Wire they belong to.
const svgObjects = new WeakMap();

// Find the object that an SVG element inside the given container belongs to.
function findObject(element, selector) {
  return svgObjects.get(element.closest(selector));
}

// The editor that was used last, there can be multiple on a page.
let activeEditor = null;

// Handles all user input in the schematic: selecting, moving, and wiring parts,
// and moving around.
class SchematicEditor {
  constructor(simulator) {
    this.simulator = simulator;
    this.root = simulator.root;
    this.svg = simulator.schematicElement;
    this.canPan = simulator.features.has('pan');
    this.canZoom = simulator.features.has('zoom');
    this.root.classList.toggle('can-pan', this.canPan);

    this.selected = null;     // selected Part or Wire
    this.press = null;        // pointer that is currently held down
    this.touches = new Map(); // active touch points, to detect a pinch
    this.wire = null;         // wire that is being drawn

    this.svg.addEventListener('pointerdown', e => this.#pointerDown(e));
    this.svg.addEventListener('contextmenu', e => {
      if (this.canPan) {
        // Firefox still shows the context menu while holding shift.
        e.preventDefault();
      }
    });
    document.addEventListener('pointerdown', e => {
      if (!this.root.contains(e.target)) {
        this.cancelWire();
        this.select(null);
      }
    });
    document.addEventListener('pointermove', e => this.#pointerMove(e));
    document.addEventListener('pointerup', e => this.#pointerUp(e));
    document.addEventListener('pointercancel', e => this.#pointerCancel(e));
    document.addEventListener('keydown', e => this.#keyDown(e));
    if (this.canZoom) {
      this.svg.addEventListener('wheel', e => {
        // This would result in a bounce effect on Safari and make the scrolling
        // a lot less smooth.
        e.preventDefault();
        if (!this.schematic?.parts) {
          return;
        }
        // Browsers send a pinch on a trackpad as ctrl+wheel, with small deltas.
        let factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.001));
        this.schematic.zoom(factor, ...this.schematic.cursorPosition(e));
      }, {passive: false});
    }
    this.#setupTools();
  }

  get schematic() {
    return this.simulator.schematic;
  }

  get canEdit() {
    return !!this.schematic?.parts && !this.root.classList.contains('compiling');
  }

  // Buttons to control the view. Not all pages have them.
  #setupTools() {
    let actions = {
      'zoom-in': () => this.schematic.zoom(1.25, 0, 0),
      'zoom-out': () => this.schematic.zoom(1/1.25, 0, 0),
      'zoom-reset': () => this.schematic.resetView(),
      'zoom-fit': () => this.schematic.zoomToFit(),
    };
    this.tools = {};
    for (let button of this.root.querySelectorAll('[data-action]')) {
      this.tools[button.dataset.action] = button;
      button.addEventListener('click', () => {
        if (this.schematic?.parts) {
          actions[button.dataset.action]();
        }
      });
    }

    let help = this.root.querySelector('.schematic-help');
    document.addEventListener('pointerdown', e => {
      if (help && !help.contains(e.target)) {
        help.open = false;
      }
    });
  }

  // Update the buttons to match the current state.
  updateTools() {
    if (this.tools['zoom-reset']) {
      this.tools['zoom-reset'].textContent = Math.round(this.schematic.scale * 100) + '%';
    }
  }

  // Select a part or wire, or nothing if the item is null.
  select(item) {
    this.selected?.setSelected(false);
    this.selected = item;
    this.selected?.setSelected(true);
  }

  // Stop everything that's going on, because the parts and wires are recreated.
  reset() {
    this.#cancelPress();
    this.cancelWire();
    this.select(null);
  }

  #deleteSelected() {
    let item = this.selected;
    if (!item || !this.canEdit) {
      return;
    }
    if (item.id === 'main') {
      console.warn('not removing main part');
      return;
    }
    this.select(null);
    let message = item.remove();
    this.simulator.saveState();
    this.simulator.worker?.postMessage(message);
  }

  #rotateSelected(angle) {
    if (this.selected instanceof Part && this.canEdit) {
      this.selected.rotate(angle);
      this.simulator.saveState();
    }
  }

  // Pointer input

  #pointerDown(e) {
    activeEditor = this;
    if (!this.schematic?.parts || newPart) {
      return;
    }
    if (e.pointerType === 'touch') {
      this.touches.set(e.pointerId, e);
      if (this.touches.size === 2 && this.canZoom && this.canPan) {
        this.#cancelPress();
        return;
      }
    }
    if (this.press || this.touches.size > 1) {
      return;
    }

    let action;
    if (e.button === 1 || e.button === 2) {
      action = this.#panAction();
      e.preventDefault(); // no autoscroll
      this.svg.focus({preventScroll: true});
    } else if (e.button === 0) {
      action = this.#findAction(e);
    }
    if (action) {
      // A press only becomes a drag once the pointer has moved a bit.
      this.press = {start: e, dragging: false, ...action};
    }
  }

  // Determine what clicking or dragging does at this location.
  #findAction(e) {
    let pin = this.canEdit && findObject(e.target, '[data-pin]');
    if (this.wire) {
      return {...this.#panAction(), click: () => this.#placeWire(pin)};
    }
    if (pin) {
      return {click: e => this.#startWire(pin, e)};
    }
    if (this.canEdit) {
      let wire = findObject(e.target, '.wire');
      if (wire) {
        return {click: () => this.select(wire)};
      }
      let part = findObject(e.target, '.board-container');
      if (part) {
        return this.#partAction(part);
      }
    }
    return {...this.#panAction(), click: () => this.select(null)};
  }

  #panAction() {
    if (!this.canPan) {
      return {};
    }
    let schematic = this.schematic;
    let x, y;
    return {
      dragClass: 'panning',
      dragStart: () => {
        x = schematic.translateX;
        y = schematic.translateY;
      },
      drag: (e, start) => {
        schematic.moveTo(
          x + (e.clientX - start.clientX) / pixelsPerMillimeter,
          y + (e.clientY - start.clientY) / pixelsPerMillimeter);
      },
    };
  }

  // Click to select a part, or drag to move it.
  #partAction(part) {
    this.select(part);
    let {x, y} = part.data;
    return {
      dragClass: 'moving',
      dragStart: () => part.releaseButtons(),
      drag: (e, start) => {
        let scale = pixelsPerMillimeter * this.schematic.scale;
        part.setPosition(
          x + (e.clientX - start.clientX) / scale,
          y + (e.clientY - start.clientY) / scale);
      },
      dragEnd: () => this.simulator.saveState(),
      cancel: () => part.setPosition(x, y),
    };
  }

  #pointerMove(e) {
    if (this.touches.has(e.pointerId)) {
      let before = [...this.touches.values()];
      this.touches.set(e.pointerId, e);
      if (before.length === 2 && this.canZoom && this.canPan) {
        this.#pinch(before, [...this.touches.values()]);
        return;
      }
    }
    if (!this.schematic?.parts || !e.isPrimary) {
      return;
    }

    let press = this.press;
    if (press && e.pointerId === press.start.pointerId) {
      const threshold = e.pointerType === 'touch' ? 8 : 4; // pixels
      if (!press.dragging && press.drag && Math.hypot(e.clientX - press.start.clientX, e.clientY - press.start.clientY) >= threshold) {
        press.dragging = true;
        this.root.classList.add(press.dragClass);
        press.dragStart(e, press.start);
      }
      if (press.dragging) {
        press.drag(e, press.start);
      }
    }
    if (this.wire && !press?.dragging) {
      this.wire.updateToMovement(e.clientX, e.clientY);
    }
  }

  // Zoom and pan using two fingers.
  #pinch(before, after) {
    if (!this.schematic?.parts) {
      return;
    }
    let measure = ([a, b]) => ({
      distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
      center: this.schematic.cursorPosition({
        clientX: (a.clientX + b.clientX) / 2,
        clientY: (a.clientY + b.clientY) / 2,
      }),
    });
    let from = measure(before);
    let to = measure(after);
    this.schematic.moveTo(
      this.schematic.translateX + to.center[0] - from.center[0],
      this.schematic.translateY + to.center[1] - from.center[1]);
    this.schematic.zoom(to.distance / Math.max(from.distance, 1), ...to.center);
  }

  #pointerUp(e) {
    this.touches.delete(e.pointerId);
    let press = this.press;
    if (!press || e.pointerId !== press.start.pointerId) {
      return;
    }
    this.#endPress();
    if (press.dragging) {
      press.dragEnd?.(e);
    } else {
      press.click?.(e);
    }
  }

  #pointerCancel(e) {
    this.touches.delete(e.pointerId);
    if (e.pointerId === this.press?.start.pointerId) {
      this.#cancelPress();
    }
  }

  #endPress() {
    if (this.press?.dragging) {
      this.root.classList.remove(this.press.dragClass);
    }
    this.press = null;
  }

  // Stop dragging, and undo what was changed by it.
  #cancelPress() {
    let press = this.press;
    this.#endPress();
    if (press?.dragging) {
      press.cancel?.();
    }
  }

  // Drawing wires

  // Start drawing a wire from the given pin.
  #startWire(pin, e) {
    this.select(null);
    this.wire = new Wire(this.schematic, pin, null);
    this.wire.updateFrom();
    this.wire.updateToMovement(e.clientX, e.clientY);
    this.schematic.schematic.querySelector('.schematic-wires').append(this.wire.line);
    this.root.classList.add('adding-wire');
  }

  // Connect the new wire to this pin. Clicking anywhere else, or on the pin
  // where the wire starts, cancels it.
  #placeWire(pin) {
    let wire = this.wire;
    if (!wire) {
      return;
    }
    if (!pin || pin === wire.from) {
      this.cancelWire();
      return;
    }
    let config = {from: wire.from.id, to: pin.id};
    if (this.schematic.findWire(config.from, config.to) >= 0) {
      console.warn('ignoring duplicate wire');
      this.cancelWire();
      return;
    }
    wire.setTo(pin);
    this.wire = null;
    this.root.classList.remove('adding-wire');
    this.schematic.state.wires.push(config);
    this.simulator.saveState();
    this.simulator.worker?.postMessage({
      type: 'add',
      wires: [config],
    });
    this.select(wire);
  }

  // Stop drawing the current wire, if there is one.
  cancelWire() {
    if (this.wire) {
      this.wire.remove();
      this.wire = null;
      this.root.classList.remove('adding-wire');
    }
  }

  // Keyboard input

  #keyDown(e) {
    if (newPart && (e.key === 'Escape' || e.key === 'Delete')) {
      // Cancel the creation of a new part.
      e.preventDefault();
      newPart.remove();
      return;
    }

    // Check whether this key is meant for this schematic.
    if (e.defaultPrevented || !this.schematic?.parts || this.root.classList.contains('no-schematic') || e.altKey || e.ctrlKey || e.metaKey) {
      return;
    }
    if (e.target === document.body ? activeEditor && activeEditor !== this : !this.root.contains(e.target)) {
      return;
    }
    if (e.target.closest('input, textarea, select, [contenteditable=true]')) {
      return;
    }
    if (this.schematic.findButton(e.key)) {
      return; // this key presses a button on the board
    }
    if (this.#handleKey(e)) {
      e.preventDefault();
    }
  }

  // Returns whether the key was used.
  #handleKey(e) {
    const arrows = {
      ArrowLeft: [1, 0],
      ArrowRight: [-1, 0],
      ArrowUp: [0, 1],
      ArrowDown: [0, -1],
    };
    let key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (key === 'Escape') {
      if (this.press?.dragging) {
        this.#cancelPress();
      } else if (this.wire) {
        this.cancelWire();
      } else {
        this.select(null);
      }
    } else if (key === 'Delete') {
      if (this.wire) {
        this.cancelWire();
      } else if (!this.press?.dragging) {
        this.#deleteSelected();
      }
    } else if (key === 'r' && !this.press?.dragging) {
      this.#rotateSelected(e.shiftKey ? -45 : 45);
    } else if (key in arrows && this.canPan && !this.press && !e.target.closest('.panels')) {
      let [x, y] = arrows[key];
      this.schematic.moveTo(this.schematic.translateX + x * 10, this.schematic.translateY + y * 10);
    } else if ((key === '+' || key === '=') && this.canZoom) {
      this.schematic.zoom(1.25, 0, 0);
    } else if (key === '-' && this.canZoom) {
      this.schematic.zoom(1/1.25, 0, 0);
    } else if (key === '0' && this.canZoom) {
      this.schematic.resetView();
    } else if (key === 'f' && this.canZoom) {
      this.schematic.zoomToFit();
    } else {
      return false;
    }
    return true;
  }
}

class Schematic {
  constructor(simulator, root, state) {
    this.simulator = simulator;
    this.root = root;
    this.state = state;
    this.schematic = root.querySelector('.schematic');
    this.propertiesContainer = root.querySelector('.panel-properties .content');
    this.powerContainer = root.querySelector('.panel-power .power-table');
    this.setSpeed(1);
    this.scale = 1; // initial scale (1mm in SVG is ~1mm on screen)
    this.translateX = 0; // initial translation (before scaling)
    this.translateY = 0;
    this.pressedKeys = {};
  }

  // getPin returns a pin object based on a given ID (such as main.D13).
  getPin(id) {
    let pos = id.lastIndexOf('.');
    if (pos < 0) {
      throw new Error('invalid pin ID');
    }
    return this.parts.get(id.slice(0, pos)).pins[id.slice(pos+1)];
  }

  // Remove and redraw all the SVG parts from scratch.
  async refresh() {
    // Load all the parts in parallel!
    let promises = [];
    for (let data of this.state.parts) {
      promises.push(Part.load(data, this));
    }
    let parts = await Promise.all(promises);

    // Remove existing SVG elements.
    this.simulator.schematicEditor.reset();
    let partsGroup = this.schematic.querySelector('.schematic-parts');
    let wireGroup = this.schematic.querySelector('.schematic-wires');
    partsGroup.innerHTML = '';
    wireGroup.innerHTML = '';

    // Put SVGs in the schematic.
    this.parts = new Map();
    let hasParts = false;
    let top = 0;
    let bottom = 0;
    for (let part of parts) {
      this.addPart(part);

      // Calculate the minimum area needed for all the parts in the schematic to
      // be visible.
      // Add a spacing of 2.5mm (~10px) so that the board has a bit of spacing
      // around it.
      if (part.rootElement) {
        hasParts = true;
        let height = parseUnitMM(part.height);
        top    = Math.min(top,    part.data.y-height/2 - 2.5);
        bottom = Math.max(bottom, part.data.y+height/2 + 2.5);
      }
    }

    // Set the height of the schematic.
    this.root.classList.toggle('no-schematic', !hasParts);
    if (hasParts) {
      let distance = Math.max(bottom*2, -top*2);
      this.schematic.style.height = distance + 'mm';
    } else {
      this.simulator.root.querySelector('.panel-tab-terminal').click();
    }

    // Workaround for Chrome positioning bug and Firefox rendering bug.
    this.simulator.fixPartsLocation();

    // Create wires.
    this.wires = [];
    for (let config of this.state.wires) {
      let from = this.getPin(config.from);
      let to = this.getPin(config.to);
      if (!from) {
        console.error('could not find "from" pin for wire:', config.from);
        continue;
      }
      if (!to) {
        console.error('could not find "to" pin for wire:', config.to);
        continue;
      }
      let wire = new Wire(this, from, to);
      this.wires.push(wire);
      wireGroup.appendChild(wire.line);
      wire.updateFrom();
      wire.updateTo();
    }
    this.#updateView();
  }

  addPart(part) {
    this.parts.set(part.id, part);
    part.createSubParts();
    for (let [id, subpart] of Object.entries(part.subparts)) {
      this.parts.set(id, subpart);
    }
    if (part.rootElement) {
      let partsGroup = this.schematic.querySelector('.schematic-parts');
      partsGroup.appendChild(part.createElement(this.schematic));
    }
  }

  // Find the button that is pressed using this key, if there is one.
  findButton(key) {
    if (key.length === 1) {
      key = key.toUpperCase(); // probably a key like 'A'
    }
    for (let part of this.parts.values()) {
      if (part.config.type === 'pushbutton' && part.config.key === key) {
        return part;
      }
    }
  }

  // Handle keyboard input and emulate these keys as physical keys.
  handleKey(e, pressed) {
    let part = this.parts && this.findButton(e.key);
    if (!part) {
      return;
    }
    let key = part.config.key;
    if (pressed && this.pressedKeys[key] === part.id) {
      // Repeat key (held down), ignore this event.
      return;
    }
    this.simulator.worker.postMessage({
      type: 'input',
      id: part.id,
      event: pressed ? 'press' : 'release',
    });
    if (pressed) {
      this.pressedKeys[key] = part.id;
    } else {
      delete this.pressedKeys[key];
    }
  }

  // Release all pressed keys when the schematic loses focus.
  handleBlur() {
    for (let [key, partId] of Object.entries(this.pressedKeys)) {
      this.simulator.worker.postMessage({
        type: 'input',
        id: partId,
        event: 'released',
      });
      delete this.pressedKeys[key];
    }
  }

  // Convert a mouse event into a logical cursor position (in millimeters from
  // the center of the schematic view, before translating/scaling).
  cursorPosition(e) {
    let schematicRect = this.simulator.schematicRect;
    let cursorX = ((e.clientX - schematicRect.left) - schematicRect.width/2) / pixelsPerMillimeter;
    let cursorY = ((e.clientY - schematicRect.top) - schematicRect.height/2) / pixelsPerMillimeter;
    return [cursorX, cursorY];
  }

  // Show all parts, as large as possible.
  zoomToFit() {
    const margin = 5; // millimeters
    const maxScale = 4;
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    let include = (x, y, width, height) => {
      left = Math.min(left, x - width/2);
      right = Math.max(right, x + width/2);
      top = Math.min(top, y - height/2);
      bottom = Math.max(bottom, y + height/2);
    };
    for (let part of this.parts.values()) {
      if (part.container) {
        let {width, height} = part.boundingSize();
        include(part.data.x, part.data.y, width, height);
      }
    }
    let {width, height} = this.simulator.schematicRect;
    if (this.root.querySelector('.schematic-view')) {
      height -= 90; // space for the buttons at the top and bottom
    }
    this.scale = Math.min(maxScale,
      width / pixelsPerMillimeter / (right - left + margin*2),
      height / pixelsPerMillimeter / (bottom - top + margin*2));
    this.moveTo(-(left + right) / 2 * this.scale, -(top + bottom) / 2 * this.scale);
  }

  // Go back to the initial zoom level and position.
  resetView() {
    this.scale = 1;
    this.moveTo(0, 0);
  }

  // Increase or decrease the scale factor with the given amount.
  zoom(factor, cursorX, cursorY) {
    let newScale = this.scale * factor; // apply scale
    newScale = Math.min(Math.max(this.scale * factor, 0.1), 50); // limit zoom amount
    if (newScale !== this.scale) {
      // Calculate distance between schematic center point and cursor, in
      // pre-scaled millimeters.
      let cursorDiffX = cursorX - this.translateX;
      let cursorDiffY = cursorY - this.translateY;
      // Calculate the change in distance between the schematic center point and
      // the cursor, before and after zooming.
      let diffX = ((cursorDiffX * this.scale) - (cursorDiffX * newScale)) / this.scale;
      let diffY = ((cursorDiffY * this.scale) - (cursorDiffY * newScale)) / this.scale;
      // Apply the new scale (pan+zoom).
      this.translateX += diffX;
      this.translateY += diffY;
      this.scale = newScale;
      this.#repositionParts();
    }
  }

  // Move (pan) the schematic to the new location.
  moveTo(translateX, translateY) {
    this.translateX = translateX;
    this.translateY = translateY;
    this.#repositionParts();
  }

  // Move parts to a new location if needed.
  #repositionParts() {
    // Update all parts (except for subparts).
    // This is done all at once (without updating wires for each part) so that
    // we don't force a reflow.
    for (let part of this.parts.values()) {
      if (!part.parent) {
        part.updatePosition();
      }
    }
    // Calculate new wire locations. This forces a single reflow.
    for (let part of this.parts.values()) {
      if (!part.parent) {
        part.calculateWires();
      }
    }
    // Calculate tooltip location (if visible).
    this.simulator.tooltip.calculatePosition();
    // Apply new wire locations. This only sets properties, so doesn't cause a
    // reflow.
    for (let part of this.parts.values()) {
      if (!part.parent) {
        part.applyWires();
      }
    }
    // Update tooltip location (if visible).
    this.simulator.tooltip.updatePosition();
    this.#updateView();
  }

  // Let the styles match the current zoom level and position.
  #updateView() {
    // Distance between the dots in the background, which is 5mm unless they
    // would be too close together or too far apart.
    let gridSize = 5 * this.scale * pixelsPerMillimeter;
    gridSize *= 2 ** -Math.round(Math.log2(gridSize / 20));
    let style = this.schematic.style;
    style.setProperty('--grid-size', gridSize + 'px');
    style.setProperty('--grid-x', this.translateX * pixelsPerMillimeter + 'px');
    style.setProperty('--grid-y', this.translateY * pixelsPerMillimeter + 'px');
    this.simulator.schematicEditor.updateTools();
  }

  // Create a 'config' struct with a flattened view of the schematic, to be sent
  // to the worker.
  configForWorker() {
    let config = {
      parts: [],
      wires: [],
    };
    for (let [id, part] of this.parts.entries()) {
      // The main part is the part running the code.
      if (id === 'main') {
        config.mainPart = 'main.' + part.config.mainPart;
      }

      // Add this part.
      config.parts.push(part.workerConfig());

      // Add internal wires. Think of them as copper traces on a board.
      for (let wire of part.config.wires || []) {
        config.wires.push({
          from: id + '.' + wire.from,
          to: id + '.' + wire.to,
        });
      }
    }

    // Wires manually added in the schematic.
    for (let wire of this.wires) {
      config.wires.push({
        from: wire.from.id,
        to: wire.to.id,
      });
    }

    return config;
  }

  // setProperties sets the list of part properties to the bottom "properties"
  // panel.
  setProperties(properties) {
    this.propertiesContainer.innerHTML = '';

    this.propertyElements = {};
    for (let property of properties) {
      // Add property name (usually the device name).
      let nameEl = document.createElement('div');
      this.propertiesContainer.appendChild(nameEl);
      nameEl.textContent = property.humanName + ':';

      // Add value of property.
      let valueEl = document.createElement('div');
      this.propertiesContainer.appendChild(valueEl);
      if (property.type === 'text') {
        // Simple text property.
        this.propertyElements[property.id] = {text: valueEl};
      } else if (property.type === 'ledstrip') {
        // Display the colors of this LED strip.
        let header = document.createElement('div');
        valueEl.classList.add('ledstrip');
        valueEl.appendChild(header);
        for (let color of property.colors) {
          let colorHeader = document.createElement('div');
          colorHeader.textContent = color.title+':';
          header.appendChild(colorHeader);
        }

        // Add information for each LED.
        let stripElements = [];
        for (let i=0; i<property.length; i++) {
          let el = document.createElement('div');
          valueEl.appendChild(el);
          let ledElements = [];
          for (let color of property.colors) {
            let channelEl = document.createElement('div');
            channelEl.classList.add('ledstrip-channel');
            el.appendChild(channelEl);
            ledElements.push(channelEl);
          }
          stripElements.push(ledElements);
        }
        this.propertyElements[property.id] = {
          colors: property.colors,
          ledstrip: stripElements,
        };
      } else {
        console.warn('unknown property type:', property.type);
      }
    }
  }

  // Update the power tab at the bottom, replace all values with the new tree.
  setPower(tree) {
    this.powerContainer.innerHTML = '<div></div><div>now</div><div>maximum</div><div>average</div>';

    this.powerElements = {};
    this.#addPowerNodes(tree, null, 0);
  }

  // Recursively add data rows to the power consumption tree view.
  #addPowerNodes(tree, parent, indent) {
    let rows = [];
    for (let i=0; i < tree.length; i++) {
      // Calculate some hacky tree symbols. This probably needs to be replaced
      // with a nice CSS tree view at some point.
      let node = tree[i];
      let prefix = '';
      if (indent > 0) {
        prefix = i == tree.length-1 ? '└ ' : '├ ';
      }

      // Add name.
      let nameEl = document.createElement('div');
      nameEl.textContent = prefix + node.node.humanName + ':';
      this.powerContainer.appendChild(nameEl);

      // Add current power consumption.
      let valueEl = document.createElement('div');
      valueEl.textContent = '?';
      this.powerContainer.appendChild(valueEl);

      // Add maximum power consumption since start.
      let maxEl = document.createElement('div');
      maxEl.textContent = '?';
      this.powerContainer.appendChild(maxEl);

      // Add average power consumption since start.
      let avgEl = document.createElement('div');
      avgEl.textContent = '?';
      this.powerContainer.appendChild(avgEl);

      // Keep track of them so we can show new values coming from the
      // simulation.
      let row = {
        parent: parent,
        element: valueEl,
        elementMax: maxEl,
        elementAvg: avgEl,
      };
      this.powerElements[node.node.id] = row;
      rows.push(row)

      // Put children in the tree view.
      if (node.children) {
        row.children = this.#addPowerNodes(node.children, row, indent+1);
      }
    }
    return rows;
  }

  // Update a (sub)part in the UI with the given updates coming from the web
  // worker that's running the simulated program.
  update(updates) {
    for (let update of updates) {
      let part = this.parts.get(update.id);

      // LED strips, like typical WS2812 strips.
      if (update.ledstrip) {
        for (let i=0; i<part.leds.length; i++) {
          let properties = update.ledstrip[i];
          part.leds[i].style.setProperty('--color', properties.color);
          part.leds[i].style.setProperty('--shadow', properties.shadow);
        }
      }

      // Displays of various sorts that render to a canvas element.
      if (update.canvas) {
        // TODO: do the createImageBitmap in the web worker.
        let imageData = new ImageData(update.canvas, part.config.width, part.config.height);
        createImageBitmap(imageData).then(bitmap => {
          part.context.drawImage(bitmap, 0, 0);
          bitmap.close();
        });
      }

      // Simple devices (like LEDs) that only need to change some CSS properties.
      for (let [key, value] of Object.entries(update.cssProperties || {})) {
        if (!part.rootElement)
          throw `part ${part.id} has no root element`;
        part.rootElement.style.setProperty('--' + key, value);
      }

      // Some parts use the Web Animation API to animate some CSS properties.
      if (part.animation) {
        // Cancel an ongoing animation if there is one.
        part.animation.cancel();
        part.animation = null;
      }
      if (update.cssBlink) {
        // Blink some CSS properties: turn them on and off at a given frequency
        // and duty cycle. This is done using an animation (instead of doing it
        // all in JS) to improve performance at high frequencies.
        let startProperties = {};
        for (let [key, value] of Object.entries(update.cssProperties || {})) {
          startProperties['--'+key] = value;
        }
        let endProperties = {};
        for (let [key, value] of Object.entries(update.cssBlink.cssPropertiesOff || {})) {
          endProperties['--'+key] = value;
        }
        part.animation = part.rootElement.animate(
          [
            startProperties,
            Object.assign({offset: update.cssBlink.dutyCycle}, startProperties),
            Object.assign({offset: update.cssBlink.dutyCycle}, endProperties),
            endProperties,
          ],
          {
            duration: update.cssBlink.period,
            iterations: Infinity,
          },
        );
      }

      // Accelerometer sensor reading, which must be done from the UI thread
      // (not a worker thread).
      part.configureAccelerometer(update.accelFrequency);

      // Update the properties panel at the bottom if needed.
      // TODO: use IntersectionObserver to only update these properties when
      // visible! That should reduce CPU usage for fast-changing properties.
      if (update.properties) {
        let prop = this.propertyElements[update.id];
        if (!prop) {
          console.error('properties not defined for ' + update.id);
        } else if (prop.text) {
          // Simple text-based property.
          prop.text.textContent = update.properties;
        } else if (prop.ledstrip) {
          // LED strip in various color combinations.
          for (let i=0; i<prop.ledstrip.length; i++) {
            let ledElements = prop.ledstrip[i];
            let values = update.properties[i];
            for (let j=0; j<ledElements.length; j++) {
              let channel = ledElements[j];
              let value = values[j];
              channel.textContent = value;
              let color = { // use the theme's ANSI colors on VS Code
                'red': 'var(--vscode-terminal-ansiRed, #f00)',
                'green': 'var(--vscode-terminal-ansiGreen, #0f0)',
                'blue': 'var(--vscode-terminal-ansiBlue, #00f)',
              }[prop.colors[j].color];
              channel.style.backgroundImage = 'linear-gradient(to left, '+color+' '+(value/255*75)+'%, transparent 0%)';
            }
          }
        } else {
          console.warn('unknown property:', update.properties);
        }
      }

      // Add the current consumption to the power panel at the bottom.
      if ('power' in update) {
        this.updatePower(update.id, update.power);
      }
    }
  }

  updatePower(id, power) {
    let row = this.powerElements[id];
    if (power.current !== row.current || power.maxCurrent !== row.maxCurrent || power.avgCurrent !== row.avgCurrent) {
      row.current = power.current;
      row.maxCurrent = power.maxCurrent;
      row.avgCurrent = power.avgCurrent;
      while (row) {
        if (row.children.length) {
          row.element.textContent = formatCurrent(sumCurrentChildren(row, 'current'));
          row.elementMax.textContent = formatCurrent(sumCurrentChildren(row, 'maxCurrent'));
          row.elementAvg.textContent = formatCurrent(sumCurrentChildren(row, 'avgCurrent'));
        } else {
          row.element.textContent = formatCurrent(row.current);
          row.elementMax.textContent = formatCurrent(row.maxCurrent);
          row.elementAvg.textContent = formatCurrent(row.avgCurrent);
        }
        row = row.parent;
      }
    }
  }

  // findWire returns the index for the first wire between the given two pins,
  // or -1 if no such wire exists.
  findWire(from, to) {
    for (let i=0; i<this.state.wires.length; i++) {
      let wire = this.state.wires[i];
      if (wire.from === from && wire.to === to || wire.from === to && wire.to === from) {
        return i;
      }
    }
    return -1;
  }

  // removeWire removes the given wire from the schematic state. It does not
  // remove the wire from the UI.
  removeWire(from, to) {
    let index = this.findWire(from, to);
    this.state.wires.splice(index, 1);
  }

  // updateConnections updates the current netlist as calculated by the web
  // worker. It is used to show connected pins and wires when hovering over
  // them.
  updateConnections(lists) {
    for (let pinIds of lists) {
      let pins = [];
      for (let pinId of pinIds) {
        let pin = this.getPin(pinId);
        if (pin) {
          pins.push(pin);
          pin.connected = pins;
        }
      }
    }
  }

  // Set the speed of the simulator, which is currently assumed to be 1 (normal
  // speed) or 0 (stopped).
  setSpeed(speed) {
    this.root.querySelector('.schematic-button-pause').disabled = false;
    this.root.classList.toggle('paused', speed === 0);
    if (this.parts) {
      for (let part of this.parts.values()) {
        part.setSpeed(speed);
      }
    }
  }
}

// highlightConnection adds the .hover-connection to all given pins and
// connected wires.
function highlightConnection(pins) {
  if (!pins) {
    return;
  }
  for (let connectedPin of pins) {
    connectedPin.element.classList.add('hover-connection');
    for (let wire of connectedPin.wires) {
      wire.line.classList.add('hover-connection');
    }
  }
}

// unhighlightConnection undoes highlightConnection.
function unhighlightConnection(pins) {
  if (!pins) {
    return;
  }
  for (let connectedPin of pins) {
    connectedPin.element.classList.remove('hover-connection');
    for (let wire of connectedPin.wires) {
      wire.line.classList.remove('hover-connection');
    }
  }
}

// Terminal at the bottom of the screen.
class Terminal {
  // Maximum number of lines in the terminal. Lines will be removed when going
  // beyond this.
  MAX_LINES = 1000;

  constructor(parent) {
    this.parent = parent;
    this.observer = new IntersectionObserver(this.#intersectionChange.bind(this));
    this.observer.observe(this.parent);
    this.parent.addEventListener('scroll', e => {
      // Update stick-to-bottom property on scroll.
      if (this.isVisible) {
        let distanceFromBottom = this.parent.scrollHeight - this.parent.scrollTop - this.parent.clientHeight;
        this.stuckToBottom = distanceFromBottom < 2;
      }
    });
    this.isVisible = true;
    this.stuckToBottom = true;
    this.lineText = '';
    this.line = null;
    this.lines = [];
  }

  #intersectionChange(entries) {
    let isVisible = entries[0].isIntersecting;
    if (isVisible && !this.isVisible) {
      // Terminal became visible, so scroll to the bottom if needed.
      if (this.stuckToBottom) {
        this.parent.scrollTop = this.parent.scrollHeight;
      }
    }
    this.isVisible = isVisible;
  }

  // Clear any existing content from the terminal (including a possible error
  // message) and insert the given message.
  clear(message) {
    for (let line of this.lines) {
      line.remove();
    }
    this.line = null;
    this.appendMessage(message);
  }

  // Append the given error message to the terminal.
  appendError(message) {
    this.appendMessage(message, 'error');
  }

  // Add a single message to the terminal.
  appendMessage(message, messageClass) {
    if (this.line && this.lineText === '\u200b') {
      // Remove previous empty line.
      this.line.remove();
      this.lines.pop();
    }
    this.line = null; // don't continue with previous line.
    let messageDiv = document.createElement('div');
    messageDiv.classList.add('message');
    messageDiv.classList.add(messageClass ? messageClass : 'info');
    messageDiv.textContent = message;
    this.#pushLine(messageDiv);
  }

  // Write the given message to the terminal, as normal text.
  write(msg) {
    // Write each line to the terminal.
    let parts = msg.split('\n');
    for (let i=0; i<parts.length; i++) {
      if (this.line === null || i !== 0) {
        this.line = document.createElement('div');
        this.line.classList.add('output');
        this.lineText = '\u200b'; // zero-width space, to show empty lines
        this.#pushLine(this.line);
      }
      this.lineText += parts[i];
      this.line.textContent = this.lineText;
    }

    // Scroll down if we're already scrolled down.
    if (this.isVisible) {
      if (this.stuckToBottom) {
        this.parent.scrollTop = this.parent.scrollHeight;
      }
    }
  }

  // Add a single element to the terminal, removing lines when there are too
  // many already in the terminal.
  #pushLine(line) {
    this.parent.appendChild(line);
    this.lines.push(line);
    while (this.lines.length > this.MAX_LINES) {
      this.lines.shift().remove();
    }
  }
}

// Tooltip that's shown when hovering over some things (like a pin).
class Tooltip {
  constructor(element, simulator) {
    this.object = null;     // the object for which this tooltip is shown
    this.element = element; // the tooltip element
    this.simulator = simulator;
    this.onremove = null;        // callback to call when the tooltip is hidden (for whatever reason)
    this.calculateCoords = null; // callback to receive the current tooltip coordinates
  }

  // Create a new tooltip, or replace an existing one.
  //
  //   object: a reference object, used to identify a tooltip for one unique object.
  //   text: the text contents of the tooltip
  //   onremove: callback to call when the tooltip is removed.
  //   calculateCoords: callback to obtain the current tooltip coordinates (returns [x, y]).
  create(object, text, onremove, calculateCoords) {
    // Replace previous tooltip, if it exists.
    if (this.object) {
      this.remove(this.object);
    }

    // Set up a new tooltip.
    this.object = object;
    this.element.textContent = text;
    this.calculateCoords = calculateCoords;
    this.calculatePosition();
    this.updatePosition();
    this.element.classList.add('visible');
    this.onremove = onremove;
  }

  // Remove a tooltip. The 'object' paramter must be the same that was passed to
  // 'create'.
  remove(object) {
    if (object !== this.object) {
      // Not the current object (e.g. a new tooltip may be shown before the old
      // one was removed).
      return;
    }

    // Remove the tooltip.
    this.element.classList.remove('visible');
    if (this.onremove) {
      this.onremove();
      this.onremove = null;
    }
    this.calculateCoords = null;
  }

  // Determine the new location of the tooltip, if there is a visible tooltip.
  // This may force a layout, but won't affect the DOM.
  calculatePosition() {
    if (this.calculateCoords !== null) {
      [this.top, this.left] = this.calculateCoords();
    }
  }

  // Apply previously calculated position (see calculatePosition) to the DOM.
  // This won't force a layout, it only writes to the DOM.
  updatePosition() {
    if (this.calculateCoords !== null) {
      let schematicRect = this.simulator.schematicRect;
      this.element.style.top = (this.top - schematicRect.y - 30) + 'px';
      this.element.style.left = (this.left - schematicRect.x - 11.5) + 'px';
    }
  }
}

// Cached JSON and SVG requests.
var requestCache = {};

// loadJSON returns the JSON at the given location and caches the result for
// later re-use. The response must not be modified.
async function loadJSON(location) {
  if (!(location in requestCache)) {
    requestCache[location] = (async () => {
      let response = await fetch(location);
      if (!response.ok) {
        throw `Could not request JSON at ${location}: HTTP error ${response.status} ${response.statusText}`;
      }
      return await response.json();
    })();
  }
  return await requestCache[location];
}

// loadSVG returns a SVG root object loaded from the given location and caches
// the result for later re-use. The response is cloned before returning, so can
// be modified by the caller.
async function loadSVG(location) {
  if (!(location in requestCache)) {
    requestCache[location] = new Promise((resolve, reject) => {
      // Load the SVG file.
      // Doing this with XHR because XHR allows setting responseType while the
      // newer fetch API doesn't.
      // Reject the request on error so that we can at least show something went
      // wrong in the UI (instead of hanging on "Restarting simulation...").
      let xhr = new XMLHttpRequest();
      xhr.open('GET', location);
      xhr.responseType = 'document';
      xhr.send();
      xhr.onload = () => {
        if (xhr.status !== 200) {
          reject(`unexpected HTTP error ${xhr.status} ${xhr.statusText} for URL ${location}`)
          return;
        }
        if (!xhr.response) {
          // This can happen for example when the response isn't an XML file.
          reject('no response received when fetching SVG');
          return;
        }
        resolve(xhr.response.rootElement);
      };
      xhr.onerror = () => {
        reject(`unknown error (status ${xhr.status}) while fetching ${location}`);
      };
    });
  }
  let svg = await requestCache[location];
  return svg.cloneNode(true);
}

// One independent part in the schematic. This might be a separate part like a
// LED, or it might be a board that itself also contains parts. Parts on a board
// are represented differently, though.
class Part {
  constructor(id, config, data, parent, schematic) {
    this.id = id;
    this.config = config;
    this.data = data;
    this.schematic = schematic;
    this.subparts = {};
    this.pins = {};
    this.parent = parent;
    this.tooltipPin = null;
    this.releaseCallbacks = []; // to release pressed buttons

    // Update data if needed.
    data.rotation = data.rotation || 0;
  }

  // Load the given part and return it (because constructor() can't be async).
  static async load(data, schematic) {
    let config = {};
    let configBaseURL = schematic.simulator.baseURL;
    if (data.location) {
      // Config object is stored in an external JSON file. Need to load that
      // first.
      let location = new URL(data.location, schematic.simulator.baseURL);
      config = await loadJSON(location);
      configBaseURL = location;
    } else if (data.config) {
      // Config is stored directly in the (modifiable) data object.
      // For example, this may be a simple part created in the Add tab.
      config = data.config;
    }
    let part = new Part(data.id, config, data, null, schematic);
    if (part.config.svg) {
      await part.#loadSVG(configBaseURL);
    }
    return part;
  }

  // loadSVG loads the 'svg' property (this.svg) of this object.
  async #loadSVG(baseURL) {
    // We load these SVGs directly into the DOM, so if they contain scripts that
    // can lead to XSS attacks. So check whether it's one of our SVGs.
    // TODO: instead checking the URL, we should either sanitize the SVGs or use
    // them inside an iframe sandbox. This would allow for custom SVGs.
    if (!RegExp('^(parts/)?[a-z0-9-]+\\.svg$').test(this.config.svg)) {
      throw 'unexpected SVG URL: ' + this.config.svg;
    }

    // Determine the SVG URL, which is relative to the board config JSON file
    // (if there is any).
    let svgUrl = new URL(this.config.svg, baseURL);

    let svg = await loadSVG(svgUrl);
    this.setRootElement(svg);
    this.width = this.rootElement.getAttribute('width');
    this.height = this.rootElement.getAttribute('height');
  }

  createSubParts() {
    this.subparts = {};
    for (let subconfig of this.config.parts || []) {
      let id = this.id + '.' + subconfig.id;
      let subpart = new Part(id, subconfig, {}, this, this.schematic);
      this.subparts[id] = subpart;
    }

    // Add a single dummy object purely for base current consumption.
    if (!this.config.type && 'baseCurrent' in this.config) {
      let id = this.id + '.basecurrent';
      let subpart = new Part(id, {
        type: 'dummy',
        humanName: 'Other',
        current: this.config.baseCurrent,
      }, {}, this, this.schematic);
      this.subparts[id] = subpart;
    }
  }

  // Create the container for the part SVG and initialize it.
  createElement(schematic) {
    this.container = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    this.container.setAttribute('class', 'board-container');

    // Add background rectangle.
    this.background = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    this.background.classList.add('background');
    this.container.appendChild(this.background);

    // Add SVG to the schematic at the correct location.
    this.svgWrapper = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    this.svgWrapper.appendChild(this.rootElement);
    this.svgWrapper.setAttribute('class', 'board-wrapper');
    this.container.appendChild(this.svgWrapper);
    this.updatePosition();

    // Add some default styles.
    if (this.config.type === 'led' && this.config.color) {
      let [r, g, b] = this.config.color;
      this.rootElement.style.setProperty('--plastic', 'rgba(' + r/2 + ', ' + g/2 + ', ' + b/2 + ', 0.8)');
    }

    svgObjects.set(this.container, this);
    this.container.ondragstart = e => false;

    // Detect parts inside the SVG file. They have a tag like
    // data-part="led".
    for (let el of this.rootElement.querySelectorAll('[data-part]')) {
      let id = this.id+'.'+el.dataset.part;
      let part = this.subparts[id];
      if (!part) {
        console.warn('part not found:', id);
        continue;
      }
      part.setRootElement(el);
    }

    // Detect pins inside the SVG file. They have an attribute like
    // data-pin="D5".
    for (let el of this.rootElement.querySelectorAll('[data-pin]')) {
      if (el.dataset.pin.includes('.')) {
        console.warn('pin name contains dot:', el.dataset.pin);
        continue;
      }
      // Add dot in the middle (only visible on hover).
      let area = el.querySelector('.area');
      let dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      dot.classList.add('pin-hover-dot');
      dot.style.cx = 'calc(' + area.getAttribute('width') + 'px / 2)';
      dot.style.cy = 'calc(' + area.getAttribute('height') + 'px / 2)';
      el.appendChild(dot);

      // Create pin, to attach wires to.
      let pin = new Pin(this, el.dataset.pin, el, dot);
      this.pins[pin.name] = pin;

      svgObjects.set(el, pin);

      // Show a tooltip when hovering over the pin.
      let pinTitle = el.dataset.title || pin.name;
      let removeTooltip = () => {
        this.tooltipPin = null;
        unhighlightConnection(pin.connected);
      }
      el.addEventListener('mouseenter', e => {
        this.tooltipPin = pin;
        highlightConnection(pin.connected);
        this.schematic.simulator.tooltip.create(pin, pinTitle, removeTooltip, () => {
          let dotRect = pin.dot.getBoundingClientRect();
          return [dotRect.y, dotRect.x + dotRect.width/2];
        });
      });
      el.addEventListener('mouseleave', () => {
        this.schematic.simulator.tooltip.remove(pin);
      });
    }

    // Detect click areas within the SVG file.
    // This is used for buttons and similar inputs.
    for (let el of this.rootElement.querySelectorAll('[data-clickarea]')) {
      let id = el.dataset.part ? this.id+'.'+el.dataset.part : this.id;
      let wasPressed = false;
      let setPressed = (pressed) => {
        if (pressed !== wasPressed) {
          if (this.schematic.simulator.root.classList.contains('adding-part')) {
            // Don't fire input events before the part has been fully added.
            return;
          }
          wasPressed = pressed;
          this.schematic.simulator.worker.postMessage({
            type: 'input',
            id: id,
            event: pressed ? 'press' : 'release',
          });
        }
      };
      this.releaseCallbacks.push(() => setPressed(false));
      el.addEventListener('pointerdown', e => {
        if (e.button === 0) {
          setPressed(true);
        }
      });
      el.addEventListener('pointerup', e => {
        setPressed(false);
      });
      el.addEventListener('pointercancel', e => {
        setPressed(false);
      });
      el.addEventListener('pointerenter', e => {
        el.style.setProperty('--hover', '1');
      })
      el.addEventListener('pointerleave', e => {
        el.style.setProperty('--hover', '0');
        // This can sometimes happen when pressing and dragging. Without the
        // pointerleave event, the button would remain in the 'pressed' state.
        setPressed(false);
      });
    }

    return this.container;
  }

  // Release the buttons that are being pressed on this part.
  releaseButtons() {
    this.releaseCallbacks.forEach(release => release());
  }

  setRootElement(el) {
    this.rootElement = el;
    this.leds = el.querySelectorAll('[data-type="rgbled"]');
    let canvas = el.querySelector('[data-type="canvas"]');
    if (canvas) {
      this.context = canvas.getContext('2d');
    }
  }

  // workerConfig returns a config object for this part to be sent to the web
  // worker.
  workerConfig() {
    if (!this.config.type) {
      // Add part as a board part. Boards aren't active, they only provide pins
      // to attach to.
      let subconfig = {
        type: 'board',
        id: this.id,
        humanName: this.config.humanName,
        pins: [],
      };
      for (let name in this.pins) {
        subconfig.pins.push(name);
      }
      return subconfig;
    }

    // Regular part (probably sitting on a board).
    return Object.assign({}, this.config, {id: this.id});
  }

  // Return workerConfigu but not just for this part but also for all sub-parts.
  // Return both the parts and the wires as an array.
  workerConfigRecursive() {
    let parts = [];
    let wires = [];

    // Add config for ourself.
    parts.push(this.workerConfig());
    for (let wire of this.config.wires || []) {
      wires.push({
        from: this.id + '.' + wire.from,
        to: this.id + '.' + wire.to,
      });
    }

    // Add config for all subparts, recursively.
    for (let subpart of Object.values(this.subparts)) {
      let [subparts, subwires] = subpart.workerConfigRecursive();
      parts.push(...subparts);
      wires.push(...subwires);
    }

    return [parts, wires];
  }

  // Return the size in millimeters of the box around this part, including
  // rotation.
  boundingSize() {
    let width = parseUnitMM(this.width);
    let height = parseUnitMM(this.height);
    let r = this.data.rotation / 180 * Math.PI;
    let cos = Math.abs(Math.cos(r));
    let sin = Math.abs(Math.sin(r));
    return {
      width: width * cos + height * sin,
      height: width * sin + height * cos,
    };
  }

  // Set a new (x, y) position in millimeters, relative to the center.
  setPosition(x, y) {
    this.data.x = x;
    this.data.y = y;
    this.updatePosition();
    this.calculateWires();
    this.applyWires();
  }

  // Rotate the part by the given number of degrees, relative to the center.
  rotate(angle) {
    this.data.rotation = (this.data.rotation + angle) % 360;
    this.updatePosition();
    this.calculateWires();
    this.applyWires();
  }

  // Update position according to this.data.x and this.data.y.
  updatePosition() {
    // Set part position relative to the center of the schematic.
    // Do this using calc() so that it stays at the correct position when
    // resizing the window.
    let scale = this.schematic.scale;
    let translateX = this.schematic.translateX;
    let translateY = this.schematic.translateY;
    let r = this.data.rotation / 180 * Math.PI;
    let x = `calc(${this.data.x*scale}mm + ${this.width} * ${-Math.cos(r)/2*scale} + ${this.height} * ${Math.sin(r)/2*scale})`;
    let y = `calc(${this.data.y*scale}mm + ${this.width} * ${-Math.sin(r)/2*scale} + ${this.height} * ${(-Math.cos(r))/2*scale})`;
    this.container.style.transform = `translate(${translateX}mm, ${translateY}mm) translate(${x}, ${y}) rotate(${this.data.rotation}deg)`;
    this.svgWrapper.style.transform = `scale(${scale})`;
    this.background.style.width = `calc(${this.width} * ${scale})`;
    this.background.style.height = `calc(${this.height} * ${scale})`;
  }

  // Call calculateFrom and calculateTo as needed on the attached wires.
  // This will cause a reflow if needed, but doesn't change the DOM.
  calculateWires() {
    for (let pin of Object.values(this.pins)) {
      for (let wire of pin.wires) {
        if (wire.from === pin) {
          wire.calculateFrom();
        }
        if (wire.to === pin) {
          wire.calculateTo();
        }
      }
    }
  }

  // Call applyFrom and applyTo as needed on the attached wires.
  // This changes some properties, but does not itself force a reflow.
  applyWires() {
    for (let pin of Object.values(this.pins)) {
      for (let wire of pin.wires) {
        if (wire.from === pin) {
          wire.applyFrom();
        }
        if (wire.to === pin) {
          wire.applyTo();
        }
      }
    }
  }

  setSelected(selected) {
    this.container.classList.toggle('selected', selected);
  }

  // Remove the part everywhere, recursively, both in the UI and in the saved
  // state. Also create a message to be sent to the web worker to remove the
  // equivalent parts and wires there but don't send it yet: this is the job of
  // the caller.
  remove() {
    // If this is a part that's currently being added, cancel that.
    if (this === newPart) {
      newPart = null;
      this.schematic.simulator.root.classList.remove('adding-part');
    }

    // Remove all wires connected to this part.
    let message = {
      type: 'remove',
      parts: [],
      wires: [],
    };
    for (let pin of Object.values(this.pins)) {
      for (let wire of pin.wires) {
        let msg = wire.remove();
        message.wires.push(...msg.wires);
      }
    }

    this.#removeRecursive(message);

    return message;
  }

  // Remove this part and all sub-parts, recursively. Add the to-be-removed
  // parts and wires to the message.
  #removeRecursive(message) {
    // Remove the main part.
    this.schematic.parts.delete(this.id);

    // Remove part from the state (if it exists: subparts don't appear in
    // state.parts).
    for (let i in this.schematic.state.parts) {
      let part = this.schematic.state.parts[i];
      if (part.id === this.id) {
        this.schematic.state.parts.splice(i, 1);
        break;
      }
    }

    message.parts.push(this.id);
    if (this.container) {
      this.container.remove();
    }
    for (let wire of this.config.wires || []) {
      message.wires.push({
        from: this.id + '.' + wire.from,
        to: this.id + '.' + wire.to,
      });
    }

    // Remove the sub-parts.
    for (let subpart of Object.values(this.subparts)) {
      subpart.#removeRecursive(message);
    }

    // Remove a pin tooltip, if it is present.
    if (this.tooltipPin) {
      this.schematic.simulator.tooltip.remove(this.tooltipPin);
    }
  }

  // Set the speed of this one part.
  setSpeed(speed) {
    if (this.animation) {
      this.animation.updatePlaybackRate(speed);
    }
  }

  // Configure the accelerometer for the given frequency, or disable the
  // accelerometer if the frequency is zero.
  // The values that are read are send back to the web worker so accelerometer
  // sensors can make user of them.
  configureAccelerometer(frequency) {
    if (this.accel) {
      this.accel.stop();
      this.accel = null;
    }
    if (!frequency) {
      return;
    }

    if (window.Accelerometer) {
      // This is the newer API, that is (as of 2025) only supported by
      // Chromium-based browsers.
      // Note: this requires the 'accelerometer' permission. However, this
      // permission seems to be granted by default in Chrome.
      this.accel = new Accelerometer({
        frequency: frequency,
        referenceFrame: 'screen', // relative to what's displayed on screen (import for rotation)
      });
      this.accel.onreading = () => this.#sendAccelData(this.accel.x, this.accel.y, this.accel.z);
      this.accel.start();
    } else {
      // This is the older deprecated API. Firefox will log a warning that it is
      // deprecated, but doesn't provide a replacement 🤷‍♀️ All modern browsers
      // support it though.
      // Safari seems to require asking for permission, which is good, but I
      // have no iPhone to test this on.
      // https://stackoverflow.com/questions/59886073/how-to-check-motion-orientation-permissionstate-in-ios-12-2-by-javascript
      // This API unfortunately doesn't provide a way to tell the update
      // frequency. In Firefox it seems to be 10Hz.
      let listener = (e) => this.#sendAccelData(
        e.accelerationIncludingGravity.x,
        e.accelerationIncludingGravity.y,
        e.accelerationIncludingGravity.z);
      window.addEventListener('devicemotion', listener);

      // Stub an Accelerometer object, so it can be stopped easily.
      this.accel = {
        stop: () => window.removeEventListener('devicemotion', listener),
      };
    }
  }

  #sendAccelData(x, y, z) {
    // The Sensor API uses m/s², but hardware sensors typically use g.
    // The value here comes from Wikipedia:
    // https://en.wikipedia.org/wiki/Standard_gravity
    const g = 9.806;

    // Determine rotation of the sensor.
    let rotation = 0;
    for (let part = this; part; part = part.parent) {
      rotation = (rotation + part.data.rotation) % 360;
    }

    // Apply this rotation.
    let rad = (360 - rotation) / 180 * Math.PI;
    [x, y] = [
      x * Math.cos(rad) + y * Math.sin(rad),
      y * Math.cos(rad) - x * Math.sin(rad),
    ];

    // Send this rotation value to the web worker to update the simulated sensor
    // state.
    this.schematic.simulator.worker.postMessage({
      type: 'input',
      id: this.id,
      event: { accel: [x/g, y/g, z/g]},
    });
  }
}

// A pin wraps a visible pin in the SVG, such as a header pin or a copper area
// on a board. Wires can be attached to such a pin.
class Pin {
  constructor(part, name, element, dot) {
    this.part = part; // Part object
    this.name = name; // pin name (string)
    this.element = element; // the containing element for this pin (with data-pin="...")
    this.dot = dot; // SVG object to use as center point
    this.wires = new Set();
  }

  get id() {
    return this.part.id + '.' + this.name;
  }

  // Get the center coordinates of this pin.
  getCoords() {
    let dotRect = this.dot.getBoundingClientRect();
    let schematicRect = this.part.schematic.simulator.schematicRect;
    let x = dotRect.x + dotRect.width/2 - schematicRect.x - schematicRect.width/2;
    let y = dotRect.y + dotRect.width/2 - schematicRect.y - schematicRect.height/2;
    return [x, y];
  }
}

// A wire is a manually drawn wire between two boards (or even between pins of
// the same board).
class Wire {
  constructor(schematic, from, to) {
    this.schematic = schematic;
    this.from = from;
    from.wires.add(this);
    if (to) {
      this.to = to;
      to.wires.add(this);
    }
    this.line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    this.line.classList.add('wire');
    svgObjects.set(this.line, this);
    this.line.addEventListener('mouseenter', e => {
      if (this.from && this.to) {
        highlightConnection(this.from.connected);
      }
    });
    this.line.addEventListener('mouseleave', e => {
      if (this.from && this.to) {
        unhighlightConnection(this.from.connected);
      }
    });
  }

  // Calculate coordinates of the 'from' side of the wire.
  calculateFrom() {
    [this.x1, this.y1] = this.from.getCoords();
  }

  // Apply coordinates previously calculated in calculateFrom().
  applyFrom() {
    this.line.setAttribute('x1', this.x1);
    this.line.setAttribute('y1', this.y1);
  }

  // Update based on the coordinates of the 'from' pin.
  updateFrom() {
    this.calculateFrom();
    this.applyFrom();
  }

  // Calculate coordinates of the 'to' side of the wire.
  calculateTo() {
    [this.x2, this.y2] = this.to.getCoords();
  }

  // Apply coordinates previously calculated in calculateTo().
  applyTo() {
    this.line.setAttribute('x2', this.x2);
    this.line.setAttribute('y2', this.y2);
  }

  // Update based on the coordinates of the 'to' pin.
  updateTo() {
    this.calculateTo();
    this.applyTo();
  }

  // Set 'to' pin. May be called when a wire is just created in the UI.
  setTo(to) {
    this.to = to;
    this.to.wires.add(this);
    this.updateTo();
  }

  // Update 'to' position based on the position of the pointer. Called from a
  // pointermove event when in the process of creating a new wire.
  updateToMovement(clientX, clientY) {
    // Calculate x2/y2 based on pointer position.
    let schematicRect = this.schematic.simulator.schematicRect;
    this.x2 = clientX - schematicRect.x - schematicRect.width/2;
    this.y2 = clientY - schematicRect.y - schematicRect.height/2;
    // Reduce length of the wire slightly so that hover still works.
    let width = this.x2 - this.x1;
    let height = this.y2 - this.y1;
    let length = Math.sqrt(width*width + height*height); // Pythagoras
    const reduce = pixelsPerMillimeter + 1;
    if (length > reduce) {
      this.x2 -= width / length * reduce;
      this.y2 -= height / length * reduce;
    } else {
      // Too close to the origin point.
      this.x2 = this.x1;
      this.y2 = this.y1;
    }
    // Update the SVG line.
    this.line.setAttribute('x2', this.x2);
    this.line.setAttribute('y2', this.y2);
  }

  setSelected(selected) {
    this.line.classList.toggle('selected', selected);
  }

  // Remove the line everwhere: from the UI and from the associated Pin objects.
  remove() {
    // This connection might be highlighted right now. Make sure it is properly
    // un-highlighted.
    unhighlightConnection(this.from.connected);

    // Remove from UI.
    this.from.wires.delete(this);
    if (this.to) {
      this.to.wires.delete(this);
    }
    this.line.remove();

    if (!this.to) {
      // Not complete, so don't need to remove the wire except from the UI.
      return;
    }

    // Remove from saved state.
    this.from.part.schematic.removeWire(this.from.id, this.to.id);

    // Remove from running circuit.
    return {
      type: 'remove',
      wires: [{from: this.from.id, to: this.to.id}],
    };
  }
}

// Part from the Add tab that follows the mouse until it is placed.
let newPart = null;

document.addEventListener('mousemove', e => {
  if (newPart) {
    let schematic = newPart.schematic;
    let [cursorX, cursorY] = schematic.cursorPosition(e);
    let posX = (cursorX - schematic.translateX) / schematic.scale;
    let posY = (cursorY - schematic.translateY) / schematic.scale;
    newPart.setPosition(posX, posY);
  }
});

// Parse CSS unit, and return the value in millimeters.
function parseUnitMM(value) {
  if (value.endsWith('mm')) {
    return parseFloat(value.slice(0, -2));
  }
  throw `unknown value: ${value}`;
}

// Parse compiler errors from the Go (or TinyGo) compiler and convert them to an
// array of diagnostics ready to give to the editor.
function parseCompilerErrors(message) {
  if (message instanceof Error) {
    // This can happen for example when the WebAssembly binary imports a
    // function that is not defined in the runner.
    return ['JavaScript error while running code:\n' + message.message, []];
  }
  let output = '';
  let diagnostics = [];
  let messageRegExp = new RegExp("^main\.go:([0-9]+)(:([0-9]+))?: (.*)\n$")
  let posRegExp = new RegExp("^main\.go:([0-9]+)(:([0-9]+))?$")
  let lines = message.split('\n');
  for (let line of lines) {
    if (line === '') continue;

    // Parse JSON build output.
    if (!line.startsWith('{')) {
      console.warn('non-JSON compiler error:', line);
      output += line + '\n';
      continue;
    }
    let data;
    try {
      data = JSON.parse(line);
    } catch (e) {
      console.warn('failed to parse JSON compiler error:', line);
      output += line + '\n';
      continue;
    }
    if (data.Action !== 'build-output') {
      continue;
    }

    // Parse error message.
    output += data.Output;
    let result = messageRegExp.exec(data.Output);
    if (result === null) {
      continue;
    }

    // Create the diagnostic to be sent to the editor.
    let diagnostic = {
      line: parseInt(result[1]),
      col: result[3] ? parseInt(result[3]) : 0,
      severity: 'error',
      message: result[4],
    };
    diagnostics.push(diagnostic)

    // Check whether there is an end position, for slightly better (IDE-like)
    // inline error messages.
    let endPosParsed = posRegExp.exec(data.EndPos);
    if (endPosParsed !== null) {
      if (parseInt(endPosParsed[1]) === diagnostic.line) {
        diagnostic.col2 = parseInt(endPosParsed[3]);
      }
    }
  }
  return [output, diagnostics];
}

// Upgrade state object if the configuration is of an older type.
function upgradeOldState(state) {
  // state.parts used to be a map. Unfortunately, maps in JSON don't keep their
  // order so parts would get reordered. So it was switched to an array instead.
  // This upgrades the parts map to a parts array (keeping the main part at the
  // beginning).
  if (!(state.parts instanceof Array)) {
    let parts = [];
    for (let [id, data] of Object.entries(state.parts)) {
      data.id = id;
      if (id === 'main') {
        parts.unshift(data);
      } else {
        parts.push(data);
      }
    }
    state.parts = parts;
  }

  // Rename SVG locations like "led-tht-5mm.svg" to "parts/led-tht-5mm.svg".
  for (let part of state.parts) {
    if (!part.config) continue;
    if (RegExp('^[a-z0-9-]+\\.svg$').test(part.config.svg)) {
      part.config.svg = 'parts/' + part.config.svg;
    }
  }
}

// Return a human readable version of the input current, which is in amperes
// (floating point).
function formatCurrent(current) {
  if (current === 0) {
    return '0';
  } else if (!current) {
    return '?'; // NaN, undefined, etc
  } else if (current < 0.001) {
    return (current * 1000 * 1000).toPrecision(3) + 'µA';
  } else if (current < 1) {
    return (current * 1000).toPrecision(3) + 'mA';
  } else {
    return current.toFixed(2) + 'A';
  }
}

// Add the current of all the children of this row together, recursively.
function sumCurrentChildren(row, property) {
  let sum = 0;
  for (let child of row.children) {
    sum += child[property] + sumCurrentChildren(child, property);
  }
  return sum;
}
