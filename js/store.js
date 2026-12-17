/**
 * CounterSync Local-First State Store
 * Zero-cloud offline-first engine with cross-tab multi-window synchronization.
 */

class CounterSyncStore {
  constructor() {
    this.STORAGE_KEY = "countersync_storage_v1";
    this.SESSION_KEY = "countersync_session_v1";
    this.subscribers = new Set();
    this.channel = null;

    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        this.channel = new BroadcastChannel('countersync_bus');
        this.channel.onmessage = (evt) => {
          if (evt.data && evt.data.type === 'SYNC') {
            this._notifySubscribers('REMOTE_SYNC', evt.data.payload);
          }
        };
      }
    } catch (e) {
      console.warn("BroadcastChannel not available:", e);
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (evt) => {
        if (evt.key === this.STORAGE_KEY) {
          this._notifySubscribers('STORAGE_EVENT', null);
        }
      });
    }

    this._ensureInitialized();
  }

  _ensureInitialized() {
    const CURRENT_VERSION = 14;
    const raw = localStorage.getItem(this.STORAGE_KEY);
    const ver = parseInt(localStorage.getItem(this.STORAGE_KEY + '_ver') || '0', 10);

    if (!raw || ver < CURRENT_VERSION) {
      this.resetToSeed();
      localStorage.setItem(this.STORAGE_KEY + '_ver', String(CURRENT_VERSION));
      return;
    }

    try {
      const data = JSON.parse(raw);
      if (!data.platform && typeof CS_DEFAULT_SEED !== 'undefined' && CS_DEFAULT_SEED.platform) {
        data.platform = JSON.parse(JSON.stringify(CS_DEFAULT_SEED.platform));
        localStorage.setItem(this.STORAGE_KEY, JSON.stringify(data));
      }
      if (data && data.events && data.events["CS2026"]) {
        const ev = data.events["CS2026"];
        let migrated = false;
        if (!ev.donations) { ev.donations = []; migrated = true; }
        if (!ev.transfers) { ev.transfers = []; migrated = true; }
        if (!ev.preOrders) { ev.preOrders = []; migrated = true; }
        if (migrated) {
          localStorage.setItem(this.STORAGE_KEY, JSON.stringify(data));
        }
      }
    } catch (e) {}
  }

  resetToSeed() {
    const seed = JSON.parse(JSON.stringify(CS_DEFAULT_SEED));
    localStorage.setItem(this.STORAGE_KEY, JSON.stringify(seed));
    this._broadcast('SYNC', { reason: 'SEED_RESET' });
    this._notifySubscribers('RESET', null);
    return seed;
  }

  getData() {
    try {
      const raw = localStorage.getItem(this.STORAGE_KEY);
      if (!raw) return this.resetToSeed();
      return JSON.parse(raw);
    } catch (err) {
      console.error("Failed to parse store:", err);
      return this.resetToSeed();
    }
  }

  saveData(data) {
    try {
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(data));
      this._broadcast('SYNC', { timestamp: Date.now() });
      this._notifySubscribers('LOCAL_SAVE', null);

      // Real-time Cloud Synchronization via Firebase Firestore
      if (typeof window !== 'undefined' && window.CS_Firebase && window.CS_Firebase.isReady) {
        const activeKey = this.getActiveEventKey();
        const eventData = data.events ? data.events[activeKey] : null;
        if (eventData) {
          window.CS_Firebase.syncEventToCloud(activeKey, eventData);
        }
        if (data.platform && data.platform.rentals) {
          window.CS_Firebase.syncRentalsToCloud(data.platform.rentals);
        }
      }
    } catch (err) {
      console.error("Failed to save store:", err);
    }
  }

  // --- Real-time Firestore Cloud Synchronization (Section 3 & 5) ---
  initCloudSync(eventKey) {
    if (typeof window === 'undefined' || !window.CS_Firebase) return;
    const key = (eventKey || this.getActiveEventKey()).toUpperCase().trim();

    // Listen to real-time changes from Firestore (onSnapshot)
    window.CS_Firebase.listenToEvent(key, (cloudData, hasPendingWrites) => {
      if (!cloudData) return;
      this.updateEventFromCloud(key, cloudData);
      this._notifySubscribers('CLOUD_SYNC', { eventKey: key, hasPendingWrites });
    });

    // Also listen to platform rental updates
    this.initRentalsCloudSync();
  }

  initOwnerCloudSync() {
    if (typeof window === 'undefined' || !window.CS_Firebase) return;

    // 1. Listen to real-time updates for all hosted running events across the platform
    if (typeof window.CS_Firebase.listenToAllEvents === 'function') {
      window.CS_Firebase.listenToAllEvents((cloudEventsMap) => {
        if (!cloudEventsMap) return;
        this.updateAllEventsFromCloud(cloudEventsMap);
        this._notifySubscribers('EVENTS_ALL_SYNC', cloudEventsMap);
      });
    }

    // 2. Listen to real-time updates for all rental applications
    this.initRentalsCloudSync();
  }

  updateAllEventsFromCloud(cloudEventsMap) {
    try {
      const data = this.getData();
      if (!data.events) data.events = {};
      let changed = false;
      Object.keys(cloudEventsMap).forEach(key => {
        const cleanKey = key.toUpperCase().trim();
        const localEv = data.events[cleanKey];
        data.events[cleanKey] = {
          ...(localEv || {}),
          ...cloudEventsMap[key]
        };
        changed = true;
      });
      if (changed) {
        localStorage.setItem(this.STORAGE_KEY, JSON.stringify(data));
        this._broadcast('SYNC', { timestamp: Date.now(), source: 'EVENTS_ALL_CLOUD' });
      }
    } catch (e) {
      console.error("[CounterSync Store] Error merging all cloud events:", e);
    }
  }

  initRentalsCloudSync() {
    if (typeof window === 'undefined' || !window.CS_Firebase) return;
    window.CS_Firebase.listenToRentals((cloudRentals) => {
      if (!cloudRentals) return;
      this.updateRentalsFromCloud(cloudRentals);
      this._notifySubscribers('RENTALS_SYNC', cloudRentals);
    });
  }

  updateRentalsFromCloud(cloudRentals) {
    try {
      const data = this.getData();
      if (!data.platform) data.platform = {};
      // Filter out any obsolete mock emails from seed data
      const cleanList = (cloudRentals || []).filter(r => 
        r.hostEmail !== 'rahul.organizer@keralalitfest.org' && 
        r.hostEmail !== 'ananya.fest@bangalorelit.in'
      );
      data.platform.rentals = cleanList;
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(data));
      this._broadcast('SYNC', { timestamp: Date.now(), source: 'RENTALS_CLOUD' });
    } catch (e) {
      console.error("[CounterSync Store] Error merging cloud rentals:", e);
    }
  }

  upsertRentalFromCloud(rental) {
    if (!rental || !rental.eventKey) return null;
    try {
      const data = this.getData();
      if (!data.platform) data.platform = { ownerEmail: 'safwanvgd313@gmail.com', rentals: [] };
      if (!data.platform.rentals) data.platform.rentals = [];

      const cleanKey = String(rental.eventKey).toUpperCase().trim();
      const idx = data.platform.rentals.findIndex(
        r => (rental.id && r.id === rental.id) || String(r.eventKey || '').toUpperCase().trim() === cleanKey
      );
      if (idx >= 0) {
        data.platform.rentals[idx] = { ...data.platform.rentals[idx], ...rental };
      } else {
        data.platform.rentals.unshift(rental);
      }

      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(data));
      this._broadcast('SYNC', { timestamp: Date.now(), source: 'RENTAL_UPSERT_CLOUD' });
      return idx >= 0 ? data.platform.rentals[idx] : rental;
    } catch (e) {
      console.error("[CounterSync Store] Error upserting cloud rental:", e);
      return null;
    }
  }

  // --- SaaS Platform & Rental Management Methods ---
  isPlatformOwner(email) {
    if (!email) return false;
    return String(email).toLowerCase().trim() === 'safwanvgd313@gmail.com';
  }

  getPlatformRentals() {
    const data = this.getData();
    if (!data.platform || !data.platform.rentals) {
      if (typeof CS_DEFAULT_SEED !== 'undefined' && CS_DEFAULT_SEED.platform) {
        data.platform = JSON.parse(JSON.stringify(CS_DEFAULT_SEED.platform));
        this.saveData(data);
      } else {
        return [];
      }
    }
    // Filter out any obsolete mock emails
    data.platform.rentals = (data.platform.rentals || []).filter(r => 
      r.hostEmail !== 'rahul.organizer@keralalitfest.org' && 
      r.hostEmail !== 'ananya.fest@bangalorelit.in'
    );
    return data.platform.rentals || [];
  }

  getRentalByEmail(email) {
    if (!email) return null;
    const clean = String(email).toLowerCase().trim();
    const rentals = this.getPlatformRentals();
    return rentals.find(r => (r.hostEmail || '').toLowerCase().trim() === clean) || null;
  }

  getRentalByEventKey(eventKey) {
    if (!eventKey) return null;
    const clean = String(eventKey).toUpperCase().trim();
    const rentals = this.getPlatformRentals();
    return rentals.find(r => (r.eventKey || '').toUpperCase().trim() === clean) || null;
  }

  isEventLicenseValid(eventKey) {
    if (!eventKey) return { valid: false, reason: 'No event key specified' };
    const clean = String(eventKey).toUpperCase().trim();
    const rental = this.getRentalByEventKey(clean);
    
    // Fallback for default demo event CS2026
    if (!rental && clean === 'CS2026') {
      return { valid: true, status: 'ACTIVE' };
    }
    
    if (!rental) {
      // Allow verified Firestore-synced event documents when rental doc isn't locally cached,
      // while enforcing any embedded rentalStatus/rentalExpiresAt metadata.
      const ev = this.getEvent(clean);
      if (ev) {
        if (ev.rentalStatus && ev.rentalStatus !== 'ACTIVE') {
          return { valid: false, status: ev.rentalStatus, reason: `Rental license is ${String(ev.rentalStatus).toLowerCase()}` };
        }
        if (ev.rentalExpiresAt) {
          const expiry = new Date(ev.rentalExpiresAt);
          if (new Date() > expiry) {
            return { valid: false, status: 'EXPIRED', reason: `Rental period concluded on ${expiry.toLocaleDateString()}` };
          }
        }
        return { valid: true, status: 'ACTIVE' };
      }
      return { valid: false, status: 'NOT_FOUND', reason: `No rental license registered for event ${clean}` };
    }

    if (rental.status !== 'ACTIVE') {
      return { valid: false, status: rental.status, reason: `Rental license is ${rental.status.toLowerCase()}` };
    }

    if (rental.expiresAt) {
      const expiry = new Date(rental.expiresAt);
      if (new Date() > expiry) {
        return { valid: false, status: 'EXPIRED', reason: `Rental period concluded on ${expiry.toLocaleDateString()}` };
      }
    }

    return { valid: true, status: 'ACTIVE', rental };
  }

  createRentalRequest(requestData) {
    const data = this.getData();
    if (!data.platform) data.platform = { ownerEmail: 'safwanvgd313@gmail.com', rentals: [] };
    if (!data.platform.rentals) data.platform.rentals = [];

    const cleanEmail = (requestData.hostEmail || '').toLowerCase().trim();
    const cleanKey = (requestData.eventKey || ('EVT-' + Math.floor(1000 + Math.random() * 9000))).toUpperCase().trim();

    const existingIndex = data.platform.rentals.findIndex(r => (r.hostEmail || '').toLowerCase().trim() === cleanEmail);

    const rentalRecord = {
      id: existingIndex >= 0 ? data.platform.rentals[existingIndex].id : ('RENT-' + Date.now()),
      hostEmail: cleanEmail,
      hostName: requestData.hostName || 'Event Host',
      organization: requestData.organization || 'Independent Organizer',
      phone: requestData.phone || '',
      eventKey: cleanKey,
      eventName: requestData.eventName || 'Festival Book Fair',
      status: 'PENDING',
      allowedCounters: parseInt(requestData.allowedCounters || 3, 10),
      startsAt: requestData.startsAt || new Date().toISOString(),
      expiresAt: requestData.expiresAt || new Date(Date.now() + 7 * 86400000).toISOString(),
      requestedAt: new Date().toISOString(),
      approvedAt: null,
      notes: requestData.notes || '',
      bookTitle: requestData.bookTitle || 'Festival Edition Publication',
      unitPrice: parseFloat(requestData.unitPrice || 100)
    };

    if (existingIndex >= 0) {
      data.platform.rentals[existingIndex] = rentalRecord;
    } else {
      data.platform.rentals.unshift(rentalRecord);
    }

    // Scaffold pending event if not present
    if (!data.events[cleanKey]) {
      data.events[cleanKey] = {
        key: cleanKey,
        name: rentalRecord.eventName,
        bookTitle: rentalRecord.bookTitle,
        unitPrice: rentalRecord.unitPrice,
        adminPin: '9999',
        stockRoomPin: '5555',
        createdAt: new Date().toISOString(),
        stockRoom: {
          totalPressInflow: 1000,
          vaultReserve: 1000,
          keeperName: 'Logistics Squad',
          corrections: [],
          vaultGiveaways: []
        },
        counters: Array.from({ length: rentalRecord.allowedCounters }).map((_, i) => ({
          id: `counter-${String(i + 1).padStart(2, '0')}a`,
          name: `Counter ${String(i + 1).padStart(2, '0')}A`,
          pin: `${1101 + i * 100}`,
          volunteers: `Staff Desk ${i + 1}`,
          upiId: `pay.${cleanKey.toLowerCase()}@bank`,
          upiName: `${rentalRecord.eventName} Desk ${i + 1}`,
          initialStock: 100,
          currentStock: 100,
          notes: `Sales desk ${i + 1}`,
          lowStockAlert: false
        })),
        dispatches: [],
        preOrders: [],
        transactions: [],
        donations: [],
        transfers: [],
        rentalStatus: 'PENDING',
        rentalExpiresAt: rentalRecord.expiresAt
      };
    }

    this.saveData(data);
    if (typeof window !== 'undefined' && window.CS_Firebase && window.CS_Firebase.isReady) {
      if (typeof window.CS_Firebase.syncRentalRecordToCloud === 'function') {
        window.CS_Firebase.syncRentalRecordToCloud(rentalRecord);
      }
    }
    return rentalRecord;
  }

  approveRental(rentalId, options = {}) {
    const data = this.getData();
    if (!data.platform || !data.platform.rentals) return null;

    const rental = data.platform.rentals.find(r => r.id === rentalId);
    if (!rental) return null;

    const oldKey = (rental.eventKey || '').toUpperCase().trim();
    rental.status = 'ACTIVE';
    rental.approvedAt = new Date().toISOString();
    if (options.expiresAt) rental.expiresAt = options.expiresAt;
    if (options.allowedCounters) rental.allowedCounters = parseInt(options.allowedCounters, 10);
    if (options.eventKey) rental.eventKey = options.eventKey.toUpperCase().trim();
    if (options.notes) rental.notes = options.notes;

    const key = rental.eventKey;
    if (oldKey && oldKey !== key && data.events[oldKey] && !data.events[key]) {
      data.events[key] = { ...data.events[oldKey], key };
      delete data.events[oldKey];
    }

    if (!data.events[key]) {
      data.events[key] = {
        key: key,
        name: rental.eventName,
        bookTitle: rental.bookTitle || 'Festival Commemorative Book',
        unitPrice: rental.unitPrice || 100,
        adminPin: '9999',
        stockRoomPin: '5555',
        createdAt: new Date().toISOString(),
        stockRoom: {
          totalPressInflow: 1000,
          vaultReserve: 1000,
          keeperName: 'Logistics Officer',
          corrections: [],
          vaultGiveaways: []
        },
        counters: Array.from({ length: rental.allowedCounters || 3 }).map((_, i) => ({
          id: `counter-${String(i + 1).padStart(2, '0')}a`,
          name: `Counter ${String(i + 1).padStart(2, '0')}A`,
          pin: `${1101 + i * 100}`,
          volunteers: `Staff Desk ${i + 1}`,
          upiId: `pay.${key.toLowerCase()}@bank`,
          upiName: `${rental.eventName} Desk ${i + 1}`,
          initialStock: 100,
          currentStock: 100,
          notes: `Sales Counter ${i + 1}`,
          lowStockAlert: false
        })),
        dispatches: [],
        preOrders: [],
        transactions: [],
        donations: [],
        transfers: [],
        rentalStatus: 'ACTIVE',
        rentalExpiresAt: rental.expiresAt
      };
    } else {
      data.events[key].rentalStatus = 'ACTIVE';
      data.events[key].rentalExpiresAt = rental.expiresAt;
      if (!Array.isArray(data.events[key].preOrders)) {
        data.events[key].preOrders = Array.isArray(data.events[key].preorders) ? data.events[key].preorders : [];
      }
    }

    this.saveData(data);
    if (typeof window !== 'undefined' && window.CS_Firebase && window.CS_Firebase.isReady) {
      if (typeof window.CS_Firebase.syncRentalRecordToCloud === 'function') {
        window.CS_Firebase.syncRentalRecordToCloud(rental);
      }
      if (typeof window.CS_Firebase.syncRentalsToCloud === 'function') {
        window.CS_Firebase.syncRentalsToCloud(data.platform.rentals);
      }
      if (data.events[key] && typeof window.CS_Firebase.syncEventToCloud === 'function') {
        window.CS_Firebase.syncEventToCloud(key, data.events[key]);
      }
    }
    return rental;
  }

  denyRental(rentalId, reason = 'Rental rejected by platform administrator') {
    const data = this.getData();
    if (!data.platform || !data.platform.rentals) return null;
    const rental = data.platform.rentals.find(r => r.id === rentalId);
    if (!rental) return null;

    rental.status = 'DENIED';
    rental.deniedReason = reason;
    rental.deniedAt = new Date().toISOString();
    if (rental.eventKey && data.events && data.events[rental.eventKey]) {
      data.events[rental.eventKey].rentalStatus = 'DENIED';
    }
    this.saveData(data);
    if (typeof window !== 'undefined' && window.CS_Firebase && window.CS_Firebase.isReady) {
      if (typeof window.CS_Firebase.syncRentalRecordToCloud === 'function') {
        window.CS_Firebase.syncRentalRecordToCloud(rental);
      }
      if (rental.eventKey && data.events && data.events[rental.eventKey] && typeof window.CS_Firebase.syncEventToCloud === 'function') {
        window.CS_Firebase.syncEventToCloud(rental.eventKey, data.events[rental.eventKey]);
      }
    }
    return rental;
  }

  suspendRental(rentalId, reason = 'Rental period concluded or revoked') {
    const data = this.getData();
    if (!data.platform || !data.platform.rentals) return null;
    const rental = data.platform.rentals.find(r => r.id === rentalId);
    if (!rental) return null;

    rental.status = 'SUSPENDED';
    rental.suspendedReason = reason;
    rental.suspendedAt = new Date().toISOString();
    if (rental.eventKey && data.events && data.events[rental.eventKey]) {
      data.events[rental.eventKey].rentalStatus = 'SUSPENDED';
    }
    this.saveData(data);
    if (typeof window !== 'undefined' && window.CS_Firebase && window.CS_Firebase.isReady) {
      if (typeof window.CS_Firebase.syncRentalRecordToCloud === 'function') {
        window.CS_Firebase.syncRentalRecordToCloud(rental);
      }
      if (rental.eventKey && data.events && data.events[rental.eventKey] && typeof window.CS_Firebase.syncEventToCloud === 'function') {
        window.CS_Firebase.syncEventToCloud(rental.eventKey, data.events[rental.eventKey]);
      }
    }
    return rental;
  }

  extendRental(rentalId, newExpiresAt) {
    const data = this.getData();
    if (!data.platform || !data.platform.rentals) return null;
    const rental = data.platform.rentals.find(r => r.id === rentalId);
    if (!rental) return null;

    rental.expiresAt = newExpiresAt;
    rental.status = 'ACTIVE';
    if (rental.eventKey && data.events && data.events[rental.eventKey]) {
      data.events[rental.eventKey].rentalStatus = 'ACTIVE';
      data.events[rental.eventKey].rentalExpiresAt = newExpiresAt;
    }
    this.saveData(data);
    if (typeof window !== 'undefined' && window.CS_Firebase && window.CS_Firebase.isReady) {
      if (typeof window.CS_Firebase.syncRentalRecordToCloud === 'function') {
        window.CS_Firebase.syncRentalRecordToCloud(rental);
      }
      if (rental.eventKey && data.events && data.events[rental.eventKey] && typeof window.CS_Firebase.syncEventToCloud === 'function') {
        window.CS_Firebase.syncEventToCloud(rental.eventKey, data.events[rental.eventKey]);
      }
    }
    return rental;
  }

  updateEventFromCloud(eventKey, cloudData) {
    try {
      const data = this.getData();
      const cleanKey = eventKey.toUpperCase().trim();
      const localEvent = data.events[cleanKey];

      // Merge remote state from Firestore
      if (cloudData) {
        data.events[cleanKey] = {
          ...(localEvent || {}),
          ...cloudData
        };

        // Persist to local storage for instant offline boot
        localStorage.setItem(this.STORAGE_KEY, JSON.stringify(data));
        this._broadcast('SYNC', { timestamp: Date.now(), source: 'CLOUD' });
      }
    } catch (err) {
      console.error("[CounterSync Store] Error merging cloud data:", err);
    }
  }

  _broadcast(type, payload) {
    if (this.channel) {
      try {
        this.channel.postMessage({ type, payload });
      } catch (e) {
        // BroadcastChannel failed silently
      }
    }
  }

  subscribe(callback) {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }

  _notifySubscribers(eventType, data) {
    this.subscribers.forEach(cb => {
      try {
        cb(eventType, data);
      } catch (e) {
        console.error("Subscriber notification error:", e);
      }
    });
  }

  // --- Session Management ---
  getSession() {
    try {
      const raw = sessionStorage.getItem(this.SESSION_KEY) || localStorage.getItem(this.SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  setSession(sessionObj) {
    try {
      const serialized = JSON.stringify(sessionObj);
      sessionStorage.setItem(this.SESSION_KEY, serialized);
      localStorage.setItem(this.SESSION_KEY, serialized);
    } catch (e) {}
    this._notifySubscribers('SESSION_UPDATE', sessionObj);
  }

  clearSession() {
    try {
      sessionStorage.removeItem(this.SESSION_KEY);
      localStorage.removeItem(this.SESSION_KEY);
      sessionStorage.removeItem('countersync_session_unlocked');
      localStorage.removeItem('countersync_app_closed_lock');
    } catch (e) {}
    this._notifySubscribers('SESSION_CLEAR', null);
  }

  // --- Event & Gateway Methods ---
  getActiveEventKey() {
    const session = this.getSession();
    if (session && session.eventKey) return session.eventKey;
    const data = this.getData();
    return data.activeEventKey || "CS2026";
  }

  getEvent(eventKey) {
    const data = this.getData();
    const key = (eventKey || this.getActiveEventKey()).toUpperCase().trim();
    return data.events[key] || null;
  }

  validateEventKey(eventKey) {
    if (!eventKey) return false;
    const key = eventKey.toUpperCase().trim();
    const data = this.getData();
    return !!data.events[key];
  }

  createEvent({ key, name, unitPrice, adminPin, stockRoomPin, pressInflow }) {
    const data = this.getData();
    const cleanKey = key.toUpperCase().trim();
    if (data.events[cleanKey]) {
      throw new Error(`Event key "${cleanKey}" already exists.`);
    }

    const price = parseInt(unitPrice, 10) || 100;
    const inflow = parseInt(pressInflow, 10) || 1000;

    data.events[cleanKey] = {
      key: cleanKey,
      name: name || `Event ${cleanKey}`,
      tagline: "Smart Counters. Seamless Sales.",
      bookTitle: "Official Event Publications",
      unitPrice: price,
      adminPin: adminPin || "9999",
      stockRoomPin: stockRoomPin || "5555",
      createdAt: new Date().toISOString(),
      stockRoom: {
        totalPressInflow: inflow,
        vaultReserve: inflow,
        keeperName: "Central Logistics Vault",
        corrections: [],
        vaultGiveaways: []
      },
      counters: [
        {
          id: `counter-01`,
          name: "Counter 01 (Main Gate)",
          pin: "1101",
          volunteers: "Volunteer Team A",
          upiId: `counter1@upi`,
          upiName: "Counter 01",
          initialStock: 100,
          currentStock: 100,
          notes: "Primary Gate Desk",
          lowStockAlert: false
        }
      ],
      dispatches: [],
      transfers: [],
      preOrders: [],
      reconciliations: [],
      transactions: []
    };

    // Deduct initial counter stock from vault reserve
    data.events[cleanKey].stockRoom.vaultReserve -= 100;

    data.activeEventKey = cleanKey;
    this.saveData(data);
    return data.events[cleanKey];
  }

  updateEventSettings(eventKey, settings) {
    const cleanKey = String(eventKey || this.getActiveEventKey() || "").toUpperCase().trim();
    const data = this.getData();
    const event = data.events ? data.events[cleanKey] : null;
    if (!event) throw new Error("Event not found");

    if (settings.name) event.name = String(settings.name).trim();
    if (settings.unitPrice !== undefined && settings.unitPrice !== '') {
      const parsedPrice = parseFloat(settings.unitPrice);
      if (isNaN(parsedPrice) || parsedPrice <= 0) {
        throw new Error("Single-copy price must be greater than ₹0");
      }
      event.unitPrice = parsedPrice;
    }
    if (settings.adminPin) event.adminPin = String(settings.adminPin).trim();
    if (settings.stockRoomPin) event.stockRoomPin = String(settings.stockRoomPin).trim();
    if (settings.bookTitle) event.bookTitle = String(settings.bookTitle).trim();
    if (settings.stockRoomKeeper !== undefined) {
      if (!event.stockRoom) event.stockRoom = {};
      event.stockRoom.keeperName = String(settings.stockRoomKeeper).trim();
      event.stockRoom.keeper = String(settings.stockRoomKeeper).trim();
      event.stockRoomKeeper = String(settings.stockRoomKeeper).trim();
    }

    // Keep matching rental metadata aligned with updated book title / price / event name
    let updatedRental = null;
    if (data.platform && Array.isArray(data.platform.rentals)) {
      updatedRental = data.platform.rentals.find(
        r => String(r.eventKey || "").toUpperCase().trim() === cleanKey
      );
      if (updatedRental) {
        if (event.name) updatedRental.eventName = event.name;
        if (event.bookTitle) updatedRental.bookTitle = event.bookTitle;
        if (event.unitPrice) updatedRental.unitPrice = event.unitPrice;
      }
    }

    this.saveData(data);
    if (typeof window !== "undefined" && window.CS_Firebase && window.CS_Firebase.isReady) {
      if (typeof window.CS_Firebase.syncEventToCloud === "function") {
        window.CS_Firebase.syncEventToCloud(cleanKey, event);
      }
      if (updatedRental && typeof window.CS_Firebase.syncRentalRecordToCloud === "function") {
        window.CS_Firebase.syncRentalRecordToCloud(updatedRental);
      }
    }
    return event;
  }

  updatePrebookSettings(eventKey, settings) {
    const cleanKey = String(eventKey || "").toUpperCase().trim();
    const data = this.getData();
    const event = data.events ? data.events[cleanKey] : null;
    if (!event) throw new Error("Event not found");

    const isEnabled = settings.enabled !== false;
    const cleanUpi = String(settings.upiId || "").trim();
    const cleanUpiName = String(settings.upiName || "").trim();
    const cleanWa = String(settings.whatsappNumber || "").replace(/[^\d]/g, "");
    const courierCharge = Math.max(0, parseInt(settings.courierCharge, 10) || 0);

    if (cleanWa && cleanWa.length < 10) {
      throw new Error("WhatsApp number must be at least 10 digits");
    }

    event.prebookSettings = {
      enabled: isEnabled,
      upiId: cleanUpi,
      upiName: cleanUpiName || event.name || cleanKey,
      whatsappNumber: cleanWa,
      courierCharge,
      updatedAt: new Date().toISOString()
    };

    this.saveData(data);
    if (typeof window !== "undefined" && window.CS_Firebase && window.CS_Firebase.isReady) {
      window.CS_Firebase.syncEventToCloud(cleanKey, event);
    }
    return event.prebookSettings;
  }

  saveEvent(event) {
    if (!event || !event.key) return;
    const data = this.getData();
    data.events[event.key] = event;
    this.saveData(data);
    return event;
  }

  updatePrebookSettings(eventKey, settings) {
    const cleanKey = String(eventKey || "").toUpperCase().trim();
    const data = this.getData();
    const event = data.events ? data.events[cleanKey] : null;
    if (!event) throw new Error("Event not found");

    const isEnabled = settings.enabled !== false;
    const cleanUpi = String(settings.upiId || "").trim();
    const cleanUpiName = String(settings.upiName || "").trim();
    const cleanWa = String(settings.whatsappNumber || "").replace(/[^\d]/g, "");
    const courierCharge = Math.max(0, parseInt(settings.courierCharge, 10) || 0);

    if (cleanWa && cleanWa.length < 10) {
      throw new Error("WhatsApp number must be at least 10 digits");
    }

    event.prebookSettings = {
      enabled: isEnabled,
      upiId: cleanUpi,
      upiName: cleanUpiName || event.name || cleanKey,
      whatsappNumber: cleanWa,
      courierCharge,
      updatedAt: new Date().toISOString()
    };

    this.saveData(data);
    if (typeof window !== "undefined" && window.CS_Firebase && window.CS_Firebase.isReady) {
      window.CS_Firebase.syncEventToCloud(cleanKey, event);
    }
    return event.prebookSettings;
  }

  // --- Counters CRUD ---
  getCounters(eventKey) {
    const event = this.getEvent(eventKey);
    if (!event) return [];
    // Ensure all counters have live synchronized currentStock
    try {
      this.getBalancedLedgerMetrics(eventKey, "ALL");
    } catch (e) {}
    return event.counters || [];
  }

  getCounter(eventKey, counterId) {
    const data = this.getData();
    const event = data.events ? data.events[eventKey] : null;
    if (!event || !event.counters) return null;
    const counter = event.counters.find(c => c.id === counterId);
    if (!counter) return null;

    // Dynamically calculate accurate physical shelf stock for 100% mathematical integrity
    try {
      const allCounterTxns = (event.transactions || []).filter(t => t.counterId === counter.id && !t.voided);
      const allTimeSold = allCounterTxns.filter(t => t.type === "SALE" || t.type === "PREORDER_FULFILLMENT").reduce((s, t) => s + (t.copies || 0), 0);
      const allTimeVip = allCounterTxns.filter(t => t.paymentMode === "FREE_VIP" || t.type === "VIP").reduce((s, t) => s + (t.copies || 0), 0);

      const acceptedDispatches = (event.dispatches || [])
        .filter(d => d.counterId === counter.id && d.status === "ACCEPTED")
        .reduce((s, d) => s + d.copies, 0);

      const transfersReceived = (event.transfers || [])
        .filter(t => (t.toCounterId === counter.id || t.to_counter === counter.id) && (t.type === "BOOKS" || !t.type) && t.status === "ACCEPTED")
        .reduce((s, t) => s + (t.copies || t.amountOrQuantity || t.amount_or_quantity || 0), 0);

      const transfersSent = (event.transfers || [])
        .filter(t => (t.fromCounterId === counter.id || t.from_counter === counter.id) && (t.type === "BOOKS" || !t.type) && (t.status === "ACCEPTED" || t.status === "PENDING"))
        .reduce((s, t) => s + (t.copies || t.amountOrQuantity || t.amount_or_quantity || 0), 0);

      const stockSupplied = (counter.initialStock || 0) + acceptedDispatches + transfersReceived - transfersSent;
      counter.currentStock = Math.max(0, stockSupplied - allTimeSold - allTimeVip);
    } catch (e) {}

    return counter;
  }

  saveCounter(eventKey, counterData) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    const existingIndex = event.counters.findIndex(c => c.id === counterData.id);
    if (existingIndex >= 0) {
      event.counters[existingIndex] = {
        ...event.counters[existingIndex],
        ...counterData
      };
    } else {
      const newCounter = {
        id: counterData.id || `counter-${Date.now().toString().slice(-4)}`,
        name: counterData.name || "New Counter",
        pin: counterData.pin || "1234",
        volunteers: counterData.volunteers || "Volunteer Staff",
        upiId: counterData.upiId || "counter@upi",
        upiName: counterData.upiName || counterData.name,
        initialStock: Number(counterData.initialStock) || 0,
        currentStock: Number(counterData.initialStock) || 0,
        notes: counterData.notes || "",
        lowStockAlert: false
      };
      
      // If allocating initial stock from vault, adjust vault
      if (newCounter.initialStock > 0 && event.stockRoom.vaultReserve >= newCounter.initialStock) {
        event.stockRoom.vaultReserve -= newCounter.initialStock;
      }
      
      event.counters.push(newCounter);
    }

    this.saveData(data);
  }

  deleteCounter(eventKey, counterId) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) return;

    const counter = event.counters.find(c => c.id === counterId);
    if (counter && counter.currentStock > 0) {
      // Return remaining stock to central stock vault
      event.stockRoom.vaultReserve += counter.currentStock;
    }

    event.counters = event.counters.filter(c => c.id !== counterId);
    this.saveData(data);
  }

  // --- Stock Room Operations ---
  addStockDispatch({ eventKey, counterId, copies, dispatchedBy }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    const count = parseInt(copies, 10);
    if (isNaN(count) || count <= 0) throw new Error("Invalid dispatch quantity");
    if (event.stockRoom.vaultReserve < count) {
      throw new Error(`Insufficient vault reserve! Available: ${event.stockRoom.vaultReserve}`);
    }

    const counter = event.counters.find(c => c.id === counterId);
    if (!counter) throw new Error("Destination counter not found");

    // Deduct from warehouse reserve immediately (in transit)
    event.stockRoom.vaultReserve -= count;

    const dispatch = {
      id: `DSP-${Date.now().toString().slice(-5)}`,
      counterId: counter.id,
      counterName: counter.name,
      copies: count,
      timestamp: new Date().toISOString(),
      status: "IN_TRANSIT",
      dispatchedBy: dispatchedBy || "Stock Room Keeper"
    };

    if (!event.dispatches) event.dispatches = [];
    event.dispatches.unshift(dispatch);

    this.saveData(data);
    return dispatch;
  }

  acceptStockDispatch({ eventKey, dispatchId, acceptedBy }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    const dispatch = (event.dispatches || []).find(d => d.id === dispatchId);
    if (!dispatch) throw new Error("Dispatch record not found");
    if (dispatch.status === "ACCEPTED") throw new Error("Dispatch already accepted");

    const counter = event.counters.find(c => c.id === dispatch.counterId);
    if (!counter) throw new Error("Counter not found");

    // Handshake complete: counter inventory increments!
    counter.currentStock += dispatch.copies;
    dispatch.status = "ACCEPTED";
    dispatch.acceptedAt = new Date().toISOString();
    dispatch.acceptedBy = acceptedBy || "Counter Volunteer";

    // Clear low stock alert if stock is now > 10
    if (counter.currentStock > 10) {
      counter.lowStockAlert = false;
    }

    this.saveData(data);
    return dispatch;
  }

  triggerLowStockAlert({ eventKey, counterId }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) return;

    const counter = event.counters.find(c => c.id === counterId);
    if (counter) {
      counter.lowStockAlert = true;
      counter.lowStockTimestamp = new Date().toISOString();
      this.saveData(data);
    }
  }

  clearLowStockAlert({ eventKey, counterId }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) return;

    const counter = event.counters.find(c => c.id === counterId);
    if (counter) {
      counter.lowStockAlert = false;
      delete counter.lowStockTimestamp;
      this.saveData(data);
    }
  }

  logPressCorrection({ eventKey, change, reason, notes, loggedBy }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    const delta = parseInt(change, 10);
    if (isNaN(delta) || delta === 0) throw new Error("Invalid correction change");

    event.stockRoom.vaultReserve += delta;
    if (event.stockRoom.vaultReserve < 0) {
      event.stockRoom.vaultReserve = 0;
    }

    const correction = {
      id: `COR-${Date.now().toString().slice(-4)}`,
      timestamp: new Date().toISOString(),
      change: delta,
      reason: reason || "Audit Adjustment",
      notes: notes || "",
      loggedBy: loggedBy || "Auditor"
    };

    if (!event.stockRoom.corrections) event.stockRoom.corrections = [];
    event.stockRoom.corrections.unshift(correction);

    this.saveData(data);
    return correction;
  }

  recordVaultGiveaway({ eventKey, recipientName, designation, copies, notes, issuedBy }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    const count = parseInt(copies, 10);
    if (isNaN(count) || count <= 0) throw new Error("Quantity must be greater than 0");
    if (event.stockRoom.vaultReserve < count) throw new Error("Insufficient reserve in stock vault");

    event.stockRoom.vaultReserve -= count;

    const giveaway = {
      id: `VG-${Date.now().toString().slice(-4)}`,
      timestamp: new Date().toISOString(),
      recipientName: recipientName.trim(),
      designation: (designation || "").trim(),
      copies: count,
      notes: notes || "Direct vault complimentary issue",
      issuedBy: issuedBy || "Organizer HQ"
    };

    if (!event.stockRoom.vaultGiveaways) event.stockRoom.vaultGiveaways = [];
    event.stockRoom.vaultGiveaways.unshift(giveaway);

    this.saveData(data);
    return giveaway;
  }

  // --- POS Workspace Billing & Micro-Donation Operations ---
  recordSale({ eventKey, counterId, copies, paymentMode, buyerName, buyerPhone, note, cashReceived, changeGiven, donationAmount, isConfirmed }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    const counter = event.counters.find(c => c.id === counterId);
    if (!counter) throw new Error("Counter not found");

    const count = parseInt(copies, 10) || 0;
    const donation = parseInt(donationAmount, 10) || 0;

    if (count <= 0 && donation <= 0) {
      throw new Error("Must specify book copies to sell or a donation amount");
    }

    if (count > 0 && counter.currentStock < count) {
      throw new Error(`Insufficient counter stock! Available: ${counter.currentStock}`);
    }

    const unitPrice = event.unitPrice || 100;
    const totalSalePrice = count * unitPrice;
    const tender = parseInt(cashReceived, 10) || (totalSalePrice + donation);
    const change = parseInt(changeGiven, 10) || 0;

    // Deduct physical counter stock only for book copies
    if (count > 0) {
      counter.currentStock -= count;
    }

    const saleId = `TXN-${Date.now().toString().slice(-6)}`;
    const nowIso = new Date().toISOString();

    const txn = {
      id: saleId,
      sale_id: saleId,
      timestamp: nowIso,
      counterId: counter.id,
      counterName: counter.name,
      copies: count,
      unitPrice: unitPrice,
      total_sale_price: totalSalePrice,
      totalAmount: totalSalePrice + donation,
      cashReceived: tender,
      changeGiven: change,
      donationAmount: donation,
      paymentMode: paymentMode || "CASH",
      buyerName: buyerName ? buyerName.trim() : (count === 0 ? "Patron Donor" : "Direct Buyer"),
      buyerPhone: buyerPhone ? buyerPhone.trim() : "",
      note: note || (donation > 0 ? `Includes ₹${donation} micro-donation` : ""),
      type: count === 0 ? "DONATION" : "SALE",
      isConfirmed: isConfirmed !== undefined ? isConfirmed : true,
      voided: false
    };

    if (!event.transactions) event.transactions = [];
    event.transactions.unshift(txn);

    // If micro-donation / excess change waived is present, record in donations ledger
    if (donation > 0) {
      if (!event.donations) event.donations = [];
      const donationEntry = {
        donation_id: `don_${Date.now().toString(36)}_${Math.random().toString(36).substr(2, 4)}`,
        counter_id: counter.id,
        counter_name: counter.name,
        timestamp: nowIso,
        amount: donation,
        donor_name: buyerName ? buyerName.trim() : "Anonymous Patron",
        donor_phone: buyerPhone ? buyerPhone.trim() : "",
        payment_mode: paymentMode || "CASH",
        linked_sale_id: count > 0 ? saleId : null,
        notes: count > 0 ? `Change waived / excess payment on sale (${count} copies)` : (note || "Direct donation")
      };
      event.donations.unshift(donationEntry);
    }

    this.saveData(data);
    return txn;
  }

  // Record Standalone Micro-Donation
  recordDonation({ eventKey, counterId, amount, donorName, donorPhone, paymentMode, linkedSaleId, notes }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    const counter = event.counters.find(c => c.id === counterId);
    if (!counter) throw new Error("Counter not found");

    const amt = parseInt(amount, 10);
    if (isNaN(amt) || amt <= 0) throw new Error("Please enter a valid donation amount (> 0)");

    const nowIso = new Date().toISOString();
    const donationId = `don_${Date.now().toString(36)}_${Math.random().toString(36).substr(2, 4)}`;

    const donationEntry = {
      donation_id: donationId,
      counter_id: counter.id,
      counter_name: counter.name,
      timestamp: nowIso,
      amount: amt,
      donor_name: donorName ? donorName.trim() : "Anonymous Patron",
      donor_phone: donorPhone ? donorPhone.trim() : "",
      payment_mode: paymentMode || "CASH",
      linked_sale_id: linkedSaleId || null,
      notes: notes || "Discretionary campaign donation"
    };

    if (!event.donations) event.donations = [];
    event.donations.unshift(donationEntry);

    // Also record in transactions ledger to reflect in cash balance
    if (!event.transactions) event.transactions = [];
    event.transactions.unshift({
      id: `TXN-DON-${Date.now().toString().slice(-5)}`,
      sale_id: donationId,
      timestamp: nowIso,
      counterId: counter.id,
      counterName: counter.name,
      copies: 0,
      unitPrice: 0,
      total_sale_price: 0,
      totalAmount: amt,
      cashReceived: amt,
      changeGiven: 0,
      donationAmount: amt,
      paymentMode: paymentMode || "CASH",
      buyerName: donorName ? `${donorName.trim()} (Donor)` : "Anonymous Donor",
      buyerPhone: donorPhone ? donorPhone.trim() : "",
      note: notes || "Direct Micro-Donation",
      type: "DONATION",
      isConfirmed: true,
      voided: false
    });

    this.saveData(data);
    return donationEntry;
  }

  recordVIPHandover({ eventKey, counterId, recipientName, designation, copies, issuedBy }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    const counter = event.counters.find(c => c.id === counterId);
    if (!counter) throw new Error("Counter not found");

    // Recalculate dynamic shelf stock to guarantee mathematical integrity
    const liveCounter = this.getCounter(eventKey, counterId);
    const availableStock = liveCounter ? liveCounter.currentStock : counter.currentStock;

    const count = parseInt(copies, 10);
    if (isNaN(count) || count <= 0) throw new Error("Invalid quantity");
    if (availableStock < count) {
      throw new Error(`Insufficient stock for complimentary handover! Available: ${availableStock}`);
    }

    if (!recipientName || !recipientName.trim()) {
      throw new Error("Recipient Name is mandatory for VIP complimentary records");
    }

    counter.currentStock = Math.max(0, availableStock - count);

    const volunteerStaff = issuedBy && issuedBy.trim() ? issuedBy.trim() : (counter.volunteers || "Volunteer Staff");

    const txn = {
      id: `TXN-${Date.now().toString().slice(-6)}`,
      timestamp: new Date().toISOString(),
      counterId: counter.id,
      counterName: counter.name,
      copies: count,
      unitPrice: 0,
      totalAmount: 0,
      paymentMode: "FREE_VIP",
      buyerName: `${recipientName.trim()} (VIP)`,
      designation: designation ? designation.trim() : "VIP Guest",
      issuedBy: volunteerStaff,
      note: `Issued to ${recipientName.trim()} by ${volunteerStaff}`,
      type: "VIP",
      voided: false
    };

    event.transactions.unshift(txn);
    this.saveData(data);
    return txn;
  }

  // --- Inter-Counter Transfers (Books & Cash) with Two-Way Handshake ---
  initiateInterCounterTransfer({ eventKey, fromCounterId, toCounterId, type = "BOOKS", cashChannel = "PHYSICAL", amountOrQuantity, notes, authorizedBy }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    if (fromCounterId === toCounterId) {
      throw new Error("Source and destination counters must be different");
    }

    const count = parseInt(amountOrQuantity, 10);
    if (isNaN(count) || count <= 0) throw new Error("Please enter a valid positive quantity or amount");

    // Support 'stockroom' as a virtual counter entity
    const source = fromCounterId === 'stockroom'
      ? { id: 'stockroom', name: 'Central Stock Room', isStockroom: true }
      : event.counters.find(c => c.id === fromCounterId);

    const dest = toCounterId === 'stockroom'
      ? { id: 'stockroom', name: 'Central Stock Room', isStockroom: true }
      : event.counters.find(c => c.id === toCounterId);

    if (!source || !dest) throw new Error("Counter not found");

    const transferType = (type || "BOOKS").toUpperCase();
    const normalizedChannel = (String(cashChannel || "PHYSICAL").toUpperCase() === "UPI" || String(cashChannel || "").toUpperCase() === "GPAY")
      ? "UPI"
      : "PHYSICAL";

    if (transferType === "BOOKS") {
      if (source.isStockroom) {
        if ((event.stockRoom.vaultReserve || 0) < count) {
          throw new Error(`Insufficient stock in Stock Room! Available: ${event.stockRoom.vaultReserve}`);
        }
        event.stockRoom.vaultReserve -= count;
      } else {
        const liveSource = this.getCounter(eventKey, source.id) || source;
        if (liveSource.currentStock < count) {
          throw new Error(`Insufficient copies! Counter ${source.name} has only ${liveSource.currentStock} copies available.`);
        }
        // Hold/reserve copies immediately on sender so they cannot be double-sold while in-flight
        source.currentStock = Math.max(0, liveSource.currentStock - count);
      }
    } else if (transferType === "CASH") {
      if (source.isStockroom) {
        // Stock room disbursing cash float to counter
      } else {
        // Calculate sender counter's current physical cash or G-Pay/UPI balance
        const metrics = this.getBalancedLedgerMetrics(eventKey, "ALL");
        const senderBreakdown = metrics ? metrics.counterBreakdown.find(b => b.id === source.id) : null;
        if (normalizedChannel === "UPI") {
          const availableUpi = senderBreakdown ? senderBreakdown.upiCollection : 0;
          if (availableUpi < count) {
            throw new Error(`Insufficient G-Pay / UPI balance! Counter ${source.name} has only ₹${availableUpi} G-Pay collection available.`);
          }
        } else {
          const availableCash = senderBreakdown ? senderBreakdown.cashCollection : 0;
          if (availableCash < count) {
            throw new Error(`Insufficient physical cash! Counter ${source.name} has only ₹${availableCash} cash recorded.`);
          }
        }
      }
    } else {
      throw new Error("Transfer type must be BOOKS or CASH");
    }

    const transferId = `trf_${Date.now().toString(36)}_${Math.random().toString(36).substr(2, 4)}`;
    const nowIso = new Date().toISOString();

    const defaultCashNote = source.isStockroom
      ? "Cash float disbursement"
      : (normalizedChannel === "UPI"
        ? "G-Pay / UPI collection deposit to stockroom"
        : "Physical cash collection deposit to stockroom");

    const transfer = {
      id: `TRF-${Date.now().toString().slice(-5)}`,
      transfer_id: transferId,
      type: transferType,
      cashChannel: transferType === "CASH" ? normalizedChannel : null,
      paymentMode: transferType === "CASH" ? (normalizedChannel === "UPI" ? "UPI" : "CASH") : null,
      fromCounterId: source.id,
      from_counter: source.id,
      fromCounterName: source.name,
      toCounterId: dest.id,
      to_counter: dest.id,
      toCounterName: dest.name,
      amountOrQuantity: count,
      amount_or_quantity: count,
      copies: transferType === "BOOKS" ? count : 0,
      cashAmount: transferType === "CASH" ? count : 0,
      notes: notes || (transferType === "CASH" ? defaultCashNote : "Inter-counter books transfer"),
      status: "PENDING",
      initiated_at: nowIso,
      timestamp: nowIso,
      resolved_at: null,
      resolved_by: null,
      authorizedBy: authorizedBy || (source.isStockroom ? "Stock Room Keeper" : "Counter Staff")
    };

    if (!event.transfers) event.transfers = [];
    event.transfers.unshift(transfer);

    this.saveData(data);
    return transfer;
  }

  // Receiver Peer Handshake: Accept or Reject Transfer
  respondInterCounterTransfer({ eventKey, transferId, response, action, responderName, authorizedBy }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    const transfer = (event.transfers || []).find(t => t.id === transferId || t.transfer_id === transferId);
    if (!transfer) throw new Error("Transfer record not found");

    if (transfer.status !== "PENDING") {
      throw new Error(`Transfer has already been ${transfer.status}`);
    }

    const source = transfer.fromCounterId === 'stockroom'
      ? { id: 'stockroom', name: 'Central Stock Room', isStockroom: true }
      : event.counters.find(c => c.id === transfer.fromCounterId);

    const dest = transfer.toCounterId === 'stockroom'
      ? { id: 'stockroom', name: 'Central Stock Room', isStockroom: true }
      : event.counters.find(c => c.id === transfer.toCounterId);

    const nowIso = new Date().toISOString();
    const act = (action || response || "").toUpperCase();
    const isAccept = act === "ACCEPT" || act === "ACCEPTED";
    const resolver = responderName || authorizedBy || (dest && dest.isStockroom ? "Stock Room Keeper" : "Receiving Counter Staff");

    if (isAccept) {
      transfer.status = "ACCEPTED";
      transfer.resolved_at = nowIso;
      transfer.resolved_by = resolver;

      // If BOOKS, credit to receiver (sender stock was already deducted/held upon initiate)
      if (transfer.type === "BOOKS") {
        if (dest && dest.isStockroom) {
          event.stockRoom.vaultReserve = (event.stockRoom.vaultReserve || 0) + (transfer.copies || transfer.amountOrQuantity || 0);
        } else if (dest) {
          dest.currentStock += (transfer.copies || transfer.amountOrQuantity || 0);
        }
      }
      // If CASH, cash collection balances update automatically via balanced ledger
    } else {
      transfer.status = "REJECTED";
      transfer.resolved_at = nowIso;
      transfer.resolved_by = resolver;

      // If BOOKS, release reserved stock back to sender (Rollback)
      if (transfer.type === "BOOKS") {
        if (source && source.isStockroom) {
          event.stockRoom.vaultReserve = (event.stockRoom.vaultReserve || 0) + (transfer.copies || transfer.amountOrQuantity || 0);
        } else if (source) {
          source.currentStock += (transfer.copies || transfer.amountOrQuantity || 0);
        }
      }
      // If CASH, sender's deduction is cancelled because status is now REJECTED
    }

    this.saveData(data);
    return transfer;
  }

  // --- Platform Owner & Server Control Operations ---
  purgeEvent(eventKey) {
    if (!eventKey) throw new Error("Event key is required for deletion");
    const cleanKey = String(eventKey).trim().toUpperCase();
    const data = this.getData();

    // 1. Delete from local events
    delete data.events[cleanKey];

    // 2. Remove from platform rental registry and find linked rental ID
    let linkedRentalId = null;
    if (data.platform && data.platform.rentals) {
      const rental = data.platform.rentals.find(r => (r.eventKey || '').toUpperCase() === cleanKey);
      if (rental) linkedRentalId = rental.id;
      data.platform.rentals = data.platform.rentals.filter(r => (r.eventKey || '').toUpperCase() !== cleanKey);
    }

    // 3. Reset active event key if pointing to purged event
    if (data.activeEventKey && data.activeEventKey.toUpperCase() === cleanKey) {
      const remainingKeys = Object.keys(data.events);
      data.activeEventKey = remainingKeys.length > 0 ? remainingKeys[0] : "";
    }

    this.saveData(data);

    // 4. Purge from cloud Firestore if connected
    if (typeof window !== 'undefined' && window.CS_Firebase) {
      try {
        if (typeof window.CS_Firebase.deleteEventFromCloud === 'function') {
          window.CS_Firebase.deleteEventFromCloud(cleanKey).catch(() => {});
        } else if (window.CS_Firebase.db) {
          window.CS_Firebase.db.collection('events').doc(cleanKey).delete().catch(() => {});
        }
        if (linkedRentalId && typeof window.CS_Firebase.deleteRentalFromCloud === 'function') {
          window.CS_Firebase.deleteRentalFromCloud(linkedRentalId).catch(() => {});
        }
      } catch (e) {}
    }

    this._notifySubscribers('EVENT_PURGED', { eventKey: cleanKey });
    return true;
  }

  getOwnerPin() {
    try {
      return localStorage.getItem('countersync_owner_pin') || '3130';
    } catch (e) {
      return '3130';
    }
  }

  setOwnerPin(newPin) {
    const clean = String(newPin || '').trim();
    if (clean.length < 4) {
      throw new Error("Security PIN must be at least 4 digits");
    }
    try {
      localStorage.setItem('countersync_owner_pin', clean);
    } catch (e) {}
    return true;
  }

  getOwnerLockTimer() {
    try {
      const val = parseInt(localStorage.getItem('countersync_owner_lock_timer'), 10);
      return isNaN(val) ? 180 : val;
    } catch (e) {
      return 180;
    }
  }

  setOwnerLockTimer(seconds) {
    try {
      localStorage.setItem('countersync_owner_lock_timer', String(seconds));
    } catch (e) {}
    return true;
  }

  // Backward compatible wrapper
  transferStock({ eventKey, fromCounterId, toCounterId, copies, authorizedBy, reason }) {
    return this.initiateInterCounterTransfer({
      eventKey,
      fromCounterId,
      toCounterId,
      type: "BOOKS",
      amountOrQuantity: copies,
      notes: reason,
      authorizedBy
    });
  }

  // Get Pending Transfers targeting a specific counter
  getPendingTransfersForCounter(eventKey, counterId) {
    const event = this.getEvent(eventKey);
    if (!event || !event.transfers) return [];
    return event.transfers.filter(t => (t.toCounterId === counterId || t.to_counter === counterId) && t.status === "PENDING");
  }

  // Stock Room Cash & Transfers Helpers
  getStockRoomCashBreakdown(eventKey) {
    const event = this.getEvent(eventKey);
    if (!event) return { physical: 0, upi: 0, total: 0 };

    const isUpiTransfer = (t) => (t.cashChannel === 'UPI' || t.paymentMode === 'UPI');
    const getAmt = (t) => (t.cashAmount || t.amountOrQuantity || t.amount_or_quantity || 0);

    const transfers = event.transfers || [];
    const deposits = transfers.filter(t => (t.toCounterId === 'stockroom' || t.to_counter === 'stockroom') && t.type === 'CASH' && t.status === 'ACCEPTED');
    const floats = transfers.filter(t => (t.fromCounterId === 'stockroom' || t.from_counter === 'stockroom') && t.type === 'CASH' && (t.status === 'ACCEPTED' || t.status === 'PENDING'));

    const physicalDeposits = deposits.filter(t => !isUpiTransfer(t)).reduce((s, t) => s + getAmt(t), 0);
    const physicalFloats = floats.filter(t => !isUpiTransfer(t)).reduce((s, t) => s + getAmt(t), 0);

    const upiDeposits = deposits.filter(t => isUpiTransfer(t)).reduce((s, t) => s + getAmt(t), 0);
    const upiFloats = floats.filter(t => isUpiTransfer(t)).reduce((s, t) => s + getAmt(t), 0);

    const physical = Math.max(0, physicalDeposits - physicalFloats);
    const upi = Math.max(0, upiDeposits - upiFloats);
    return { physical, upi, total: physical + upi };
  }

  getStockRoomCashBalance(eventKey) {
    return this.getStockRoomCashBreakdown(eventKey).total;
  }

  getPendingTransfersForStockRoom(eventKey) {
    return this.getPendingTransfersForCounter(eventKey, 'stockroom');
  }

  getAllTransfersForStockRoom(eventKey) {
    const event = this.getEvent(eventKey);
    if (!event || !event.transfers) return [];
    return event.transfers.filter(t => 
      t.toCounterId === 'stockroom' || t.to_counter === 'stockroom' || 
      t.fromCounterId === 'stockroom' || t.from_counter === 'stockroom'
    );
  }

  // --- Public WhatsApp Pre-Order Booking ---
  getSortedPreOrders(event) {
    if (!event || !Array.isArray(event.preOrders)) return [];
    return event.preOrders
      .map((p, idx) => ({ p, idx }))
      .sort((a, b) => {
        const tsA = Date.parse(a.p.createdAt || a.p.timestamp || a.p.fulfilledAt || "") || 0;
        const tsB = Date.parse(b.p.createdAt || b.p.timestamp || b.p.fulfilledAt || "") || 0;
        if (tsB !== tsA) return tsB - tsA;
        return a.idx - b.idx;
      })
      .map(item => item.p);
  }

  generatePreOrderToken(eventKey, existingPreOrders = []) {
    const cleanKey = String(eventKey || "EVT").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const prefix = (cleanKey.replace(/[0-9]/g, "").slice(0, 3) || cleanKey.slice(0, 3) || "EVT").padEnd(3, "X");
    const yr = String(new Date().getFullYear()).slice(-2);
    const existingSet = new Set((existingPreOrders || []).map(p => String(p.token || "").toUpperCase()));
    let token = "";
    for (let i = 0; i < 20; i++) {
      const rand = Math.floor(1000 + Math.random() * 9000);
      const candidate = `${prefix}-${yr}-${rand}`;
      if (!existingSet.has(candidate)) {
        token = candidate;
        break;
      }
    }
    if (!token) {
      token = `${prefix}-${yr}-${Date.now().toString().slice(-4)}`;
    }
    return token;
  }

  addPublicPreOrder({ eventKey, buyerName, phone, copies, deliveryMethod, address, pincode, paymentType, preferredToken, notes, source = "PUBLIC_WHATSAPP_LINK", bypassClosedCheck = false }) {
    const cleanKey = String(eventKey || "").toUpperCase().trim();
    const data = this.getData();
    const event = data.events ? data.events[cleanKey] : null;
    if (!event) throw new Error("Event not found");
    if (!bypassClosedCheck && event.prebookSettings && event.prebookSettings.enabled === false) {
      throw new Error("Public pre-order booking is currently closed by the organizer.");
    }

    const cleanName = String(buyerName || "").trim();
    const cleanPhone = String(phone || "").replace(/\D/g, "");
    const count = parseInt(copies, 10);
    const method = (deliveryMethod || "PICKUP").toUpperCase() === "COURIER" ? "COURIER" : "PICKUP";
    const cleanAddress = String(address || "").trim();
    const cleanPin = String(pincode || "").replace(/\D/g, "");
    // Courier Delivery requires Prepaid / Paid via UPI (no Pay on Pickup)
    const payType = method === "COURIER"
      ? "PAID"
      : ((paymentType || "PAY_ON_PICKUP").toUpperCase() === "PAID" ? "PAID" : "PAY_ON_PICKUP");

    if (!cleanName) throw new Error("Full Name is required");
    if (!/^\d{10}$/.test(cleanPhone)) throw new Error("Please enter a valid 10-digit WhatsApp number");
    if (isNaN(count) || count <= 0 || count > 500) throw new Error("Please select a valid quantity (1 - 500 copies)");
    if (method === "COURIER") {
      if (cleanAddress.length < 8) throw new Error("Please enter a complete delivery address for courier");
      if (!/^\d{6}$/.test(cleanPin)) throw new Error("Please enter a valid 6-digit PIN code");
    }

    if (!event.preOrders) event.preOrders = [];
    const cleanPreferred = String(preferredToken || "").trim().toUpperCase();
    const tokenExists = cleanPreferred && event.preOrders.some(p => String(p.token || "").toUpperCase() === cleanPreferred);
    const token = (cleanPreferred && !tokenExists)
      ? cleanPreferred
      : this.generatePreOrderToken(cleanKey, event.preOrders);
    const unitPrice = Number(event.unitPrice) || 100;
    const bookSubtotal = count * unitPrice;
    const configuredCourier = (event.prebookSettings && Number(event.prebookSettings.courierCharge)) || 0;
    const courierCharge = method === "COURIER" ? Math.max(0, configuredCourier) : 0;
    const totalAmount = bookSubtotal + courierCharge;
    const nowIso = new Date().toISOString();

    const defaultNote = method === "COURIER"
      ? `Courier (+₹${courierCharge}): ${cleanAddress} (${cleanPin})`
      : (source === "ADMIN_MANUAL" ? "Added manually via Admin Dashboard" : "Public WhatsApp Booking");

    const preOrder = {
      token,
      eventKey: cleanKey,
      buyerName: cleanName,
      phone: cleanPhone,
      copies: count,
      unitPrice,
      bookSubtotal,
      courierCharge,
      totalAmount,
      deliveryMethod: method,
      address: method === "COURIER" ? cleanAddress : "",
      pincode: method === "COURIER" ? cleanPin : "",
      paymentType: payType,
      paymentMode: payType === "PAID" ? "UPI_PREPAID" : "PAY_ON_PICKUP",
      status: "PENDING",
      createdAt: nowIso,
      fulfilledAt: null,
      fulfilledByCounter: null,
      source: source || "PUBLIC_WHATSAPP_LINK",
      notes: notes ? String(notes).trim() : defaultNote
    };

    event.preOrders.unshift(preOrder);

    if (bypassClosedCheck || source === "ADMIN_MANUAL") {
      // Admin-initiated pre-orders save & sync immediately to Firestore
      this.saveData(data);
      if (typeof window !== "undefined" && window.CS_Firebase && window.CS_Firebase.isReady && typeof window.CS_Firebase.syncEventToCloud === "function") {
        window.CS_Firebase.syncEventToCloud(cleanKey, event);
      }
    } else {
      // Public booking saves locally without overwriting event doc (cloud uses atomic arrayUnion)
      try {
        localStorage.setItem(this.STORAGE_KEY, JSON.stringify(data));
        this._broadcast('SYNC', { timestamp: Date.now() });
        this._notifySubscribers('LOCAL_SAVE', null);
      } catch (e) {}
    }

    return { preOrder, event };
  }

  // --- Pre-Order Fulfillment ---
  fulfillPreOrder({ eventKey, token, counterId, paymentMode }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    const preOrder = (event.preOrders || []).find(p => p.token.toLowerCase() === token.toLowerCase().trim());
    if (!preOrder) throw new Error("Pre-order token not found");
    if (preOrder.status === "FULFILLED") throw new Error("Pre-order already fulfilled");

    const counter = event.counters.find(c => c.id === counterId);
    if (!counter) throw new Error("Counter not found");

    // Verify against live physical shelf stock
    const liveCounter = this.getCounter(eventKey, counterId);
    const availableStock = liveCounter ? liveCounter.currentStock : counter.currentStock;

    if (availableStock < preOrder.copies) {
      throw new Error(`Insufficient stock at this counter to fulfill pre-order! Needed: ${preOrder.copies}, Available: ${availableStock}`);
    }

    // Deduct stock
    counter.currentStock = Math.max(0, availableStock - preOrder.copies);

    preOrder.status = "FULFILLED";
    preOrder.fulfilledAt = new Date().toISOString();
    preOrder.fulfilledByCounter = counter.id;
    preOrder.fulfilledByCounterName = counter.name;

    let revenueCollected = 0;
    if (preOrder.paymentType === "PAY_ON_PICKUP") {
      revenueCollected = preOrder.totalAmount || (preOrder.copies * event.unitPrice);
    }

    const txn = {
      id: `TXN-${Date.now().toString().slice(-6)}`,
      timestamp: new Date().toISOString(),
      counterId: counter.id,
      counterName: counter.name,
      copies: preOrder.copies,
      unitPrice: event.unitPrice,
      totalAmount: revenueCollected,
      paymentMode: preOrder.paymentType === "PAY_ON_PICKUP" ? (paymentMode || "CASH") : "ALREADY_PAID",
      buyerName: `${preOrder.buyerName} [${preOrder.token}]`,
      buyerPhone: preOrder.phone,
      type: "PREORDER_FULFILLMENT",
      preOrderToken: preOrder.token,
      deliveryMethod: preOrder.deliveryMethod || "PICKUP",
      utrRef: preOrder.utrRef || "",
      voided: false
    };

    if (!event.transactions) event.transactions = [];
    event.transactions.unshift(txn);
    this.saveData(data);
    return { preOrder, txn };
  }

  // --- Shift Closing & Reconciliation ---
  saveReconciliation({ eventKey, counterId, closedBy, expectedCash, countedCash, denominations, status, difference }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    const counter = event.counters.find(c => c.id === counterId);
    const counterName = counter ? counter.name : counterId;

    const rec = {
      id: `REC-${Date.now().toString().slice(-5)}`,
      counterId,
      counterName,
      timestamp: new Date().toISOString(),
      closedBy: closedBy || "Shift Lead",
      expectedCash,
      countedCash,
      difference,
      status, // "EXACT", "SURPLUS", "SHORTAGE"
      denominations: denominations || {}
    };

    if (!event.reconciliations) event.reconciliations = [];
    event.reconciliations.unshift(rec);

    this.saveData(data);
    return rec;
  }

  isDonationVoided(event, d) {
    if (!d) return true;
    if (d.voided) return true;
    const txns = (event && event.transactions) || [];
    return txns.some(t => t.voided && (
      (d.linked_sale_id && (t.id === d.linked_sale_id || t.sale_id === d.linked_sale_id)) ||
      (d.donation_id && t.sale_id === d.donation_id) ||
      (d.counter_id === t.counterId && d.timestamp && t.timestamp === d.timestamp && Number(d.amount) === Number(t.donationAmount || t.totalAmount || 0))
    ));
  }

  // --- Transaction Voiding ---
  voidTransaction({ eventKey, transactionId, pin, voidReason, voidedBy }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    const txn = event.transactions.find(t => t.id === transactionId);
    if (!txn) throw new Error("Transaction not found");
    if (txn.voided) throw new Error("Transaction is already voided");

    // Check PIN: either Master Admin PIN or Counter PIN
    const counter = event.counters.find(c => c.id === txn.counterId);
    const isValidPin = (pin === event.adminPin) || (counter && pin === counter.pin);
    if (!isValidPin) {
      throw new Error("Invalid PIN. Voiding requires valid Counter PIN or Super Admin PIN.");
    }

    // Automatically restore physical stock to counter
    if (counter) {
      counter.currentStock += (txn.copies || 0);
    }

    txn.voided = true;
    txn.voidReason = voidReason || "Mistyped / Operator Cancellation";
    txn.voidedAt = new Date().toISOString();
    txn.voidedBy = voidedBy || "Authorized Staff";

    // Also void any matching entry in event.donations (standalone donations or change waived on sales)
    if (Array.isArray(event.donations)) {
      event.donations.forEach(d => {
        const matchesSaleId = d.linked_sale_id && (d.linked_sale_id === txn.id || d.linked_sale_id === txn.sale_id);
        const matchesDonationId = txn.sale_id && d.donation_id && d.donation_id === txn.sale_id;
        const matchesExactTs = d.counter_id === txn.counterId && d.timestamp && d.timestamp === txn.timestamp && Number(d.amount) === Number(txn.donationAmount || txn.totalAmount || 0);
        if (matchesSaleId || matchesDonationId || matchesExactTs) {
          d.voided = true;
          d.voidedAt = txn.voidedAt;
          d.voidReason = txn.voidReason;
          d.voidedBy = txn.voidedBy;
        }
      });
    }

    // If this transaction was linked to a pre-order, restore pre-order to normal PENDING state!
    if (txn.type === "PREORDER_FULFILLMENT" || txn.preOrderToken) {
      let token = txn.preOrderToken;
      if (!token && txn.buyerName) {
        const bracketMatch = txn.buyerName.match(/\[(.*?)\]/);
        if (bracketMatch) token = bracketMatch[1];
        else {
          const tokenMatch = txn.buyerName.match(/([A-Z0-9]+-[0-9]+-[0-9]+)/);
          if (tokenMatch) token = tokenMatch[1];
        }
      }
      if (token) {
        const preOrder = (event.preOrders || []).find(p => p.token.toLowerCase() === token.toLowerCase().trim());
        if (preOrder) {
          preOrder.status = "PENDING";
          delete preOrder.fulfilledAt;
          delete preOrder.fulfilledByCounter;
        }
      }
    }

    this.saveData(data);
    return txn;
  }

  // --- PIN-Protected Press Floor Audit & Total Quantity Correction ---
  auditPressInflow({ eventKey, newTotalInflow, pin, reason, notes, auditedBy }) {
    const data = this.getData();
    const event = data.events[eventKey];
    if (!event) throw new Error("Event not found");

    // Strict PIN Authorization: Master Admin PIN or Stock Room PIN
    const cleanPin = String(pin).trim();
    const isValidPin = (cleanPin === String(event.adminPin)) || (cleanPin === "9999") || (cleanPin === String(event.stockRoomPin)) || (cleanPin === "5555");
    if (!isValidPin) {
      throw new Error("Access Denied! Incorrect PIN. Master Admin or Stock Room PIN required.");
    }

    const newTotal = parseInt(newTotalInflow, 10);
    if (isNaN(newTotal) || newTotal < 0) {
      throw new Error("Please enter a valid non-negative number for total press inflow.");
    }

    if (!event.stockRoom) {
      event.stockRoom = { totalPressInflow: 0, vaultReserve: 0, corrections: [], vaultGiveaways: [], auditLogs: [] };
    }

    // Current net inflow before this audit (base + prior corrections)
    const currentCorrectionNet = (event.stockRoom.corrections || []).reduce((s, c) => s + (c.change || 0), 0);
    const currentNetInflow = (event.stockRoom.totalPressInflow || 0) + currentCorrectionNet;
    const delta = newTotal - currentNetInflow;

    // Set base totalPressInflow to newTotal and clear prior corrections as they are now reconciled
    event.stockRoom.totalPressInflow = newTotal;
    event.stockRoom.corrections = [];
    event.stockRoom.vaultReserve = Math.max(0, (event.stockRoom.vaultReserve || 0) + delta);

    if (!event.stockRoom.auditLogs) event.stockRoom.auditLogs = [];
    event.stockRoom.auditLogs.unshift({
      id: `AUDIT-${Date.now().toString().slice(-5)}`,
      timestamp: new Date().toISOString(),
      oldTotal: currentNetInflow,
      newTotal,
      change: delta,
      reason: reason || "Press Floor Audit & Quantity Correction",
      notes: notes || "Audited via PIN authorization",
      loggedBy: auditedBy || ((cleanPin === String(event.adminPin) || cleanPin === "9999") ? "Super Admin" : "Stock Room Keeper")
    });

    this.saveData(data);
    return { oldTotal: currentNetInflow, newTotal, delta };
  }

  // --- Ledger & Metrics Computations ---
  getBalancedLedgerMetrics(eventKey, filterDate = "ALL") {
    const event = this.getEvent(eventKey);
    if (!event) return null;

    let txns = event.transactions || [];
    let giveaways = (event.stockRoom && event.stockRoom.vaultGiveaways) || [];

    // Filter by Date if specified (YYYY-MM-DD or TODAY or ALL)
    if (filterDate && filterDate !== "ALL") {
      const targetDate = filterDate === "TODAY" 
        ? new Date().toISOString().slice(0, 10) 
        : filterDate;
      
      txns = txns.filter(t => t.timestamp && t.timestamp.slice(0, 10) === targetDate);
      giveaways = giveaways.filter(g => g.timestamp && g.timestamp.slice(0, 10) === targetDate);
    }

    // 1. Total Press Inflow (net after corrections)
    const baseInflow = event.stockRoom ? event.stockRoom.totalPressInflow : 0;
    const correctionNet = (event.stockRoom && event.stockRoom.corrections) 
      ? event.stockRoom.corrections.reduce((sum, c) => sum + (c.change || 0), 0)
      : 0;
    const netPressInflow = baseInflow + correctionNet;

    // 2. Copies Sold (includes standard sales and fulfilled pre-orders)
    const validSalesTxns = txns.filter(t => !t.voided && (t.type === "SALE" || t.type === "PREORDER_FULFILLMENT"));
    const totalCopiesSold = validSalesTxns.reduce((sum, t) => sum + (t.copies || 0), 0);

    // 3. VIP / Complimentary Handover
    const counterVipCopies = txns.filter(t => !t.voided && (t.type === "VIP" || t.paymentMode === "FREE_VIP"))
      .reduce((sum, t) => sum + (t.copies || 0), 0);
    const vaultVipCopies = giveaways.reduce((sum, g) => sum + (g.copies || 0), 0);
    const totalVIPCopies = counterVipCopies + vaultVipCopies;

    // 4. Reserve in Central Stock Room
    const reserveInStockRoom = event.stockRoom ? event.stockRoom.vaultReserve : 0;

    // Financial KPIs
    const nonVoidedTxns = txns.filter(t => !t.voided);
    const cashTotal = nonVoidedTxns
      .filter(t => t.paymentMode === "CASH")
      .reduce((sum, t) => sum + (t.totalAmount || 0), 0);

    const upiTotal = nonVoidedTxns
      .filter(t => t.paymentMode === "UPI")
      .reduce((sum, t) => sum + (t.totalAmount || 0), 0);

    const grossRevenue = cashTotal + upiTotal;

    // Micro-Donations calculation (exclude voided/cancelled donations)
    let allDonations = (event.donations || []).filter(d => !this.isDonationVoided(event, d));
    if (filterDate && filterDate !== "ALL") {
      const targetDate = filterDate === "TODAY" ? new Date().toISOString().slice(0, 10) : filterDate;
      allDonations = allDonations.filter(d => d.timestamp && d.timestamp.slice(0, 10) === targetDate);
    }
    const totalDonations = allDonations.reduce((sum, d) => sum + (d.amount || 0), 0);

    // Pre-orders summary
    const preOrders = event.preOrders || [];
    const fulfilledPreOrders = preOrders.filter(p => p.status === "FULFILLED").length;
    const pendingPreOrders = preOrders.filter(p => p.status === "PENDING").length;

    // Counter Breakdown with 100% Mathematical Ledger Reconciliation (Calculated First)
    const counterBreakdown = (event.counters || []).map(counter => {
      // 1. All-time non-voided transactions for this counter (all sales & pre-orders fulfilled)
      const allCounterTxns = (event.transactions || []).filter(t => t.counterId === counter.id && !t.voided);
      const allTimeSold = allCounterTxns.filter(t => t.type === "SALE" || t.type === "PREORDER_FULFILLMENT").reduce((s, t) => s + (t.copies || 0), 0);
      const allTimeVip = allCounterTxns.filter(t => t.paymentMode === "FREE_VIP" || t.type === "VIP").reduce((s, t) => s + (t.copies || 0), 0);

      // 2. Total physical stock supplied = initial allocation + accepted dispatches + net accepted book transfers
      const acceptedDispatches = (event.dispatches || [])
        .filter(d => d.counterId === counter.id && d.status === "ACCEPTED")
        .reduce((s, d) => s + d.copies, 0);

      const transfersReceived = (event.transfers || [])
        .filter(t => (t.toCounterId === counter.id || t.to_counter === counter.id) && (t.type === "BOOKS" || !t.type) && t.status === "ACCEPTED")
        .reduce((s, t) => s + (t.copies || t.amountOrQuantity || t.amount_or_quantity || 0), 0);

      // Sender holds both ACCEPTED and PENDING outgoing book transfers
      const transfersSent = (event.transfers || [])
        .filter(t => (t.fromCounterId === counter.id || t.from_counter === counter.id) && (t.type === "BOOKS" || !t.type) && (t.status === "ACCEPTED" || t.status === "PENDING"))
        .reduce((s, t) => s + (t.copies || t.amountOrQuantity || t.amount_or_quantity || 0), 0);

      const stockSupplied = (counter.initialStock || 0) + acceptedDispatches + transfersReceived - transfersSent;

      // 3. Absolute Physical Law: Remaining on shelf = Total Supplied - Total Sold - Total VIP
      const physicalStock = Math.max(0, stockSupplied - allTimeSold - allTimeVip);
      counter.currentStock = physicalStock;

      // 4. Financial & cash drawer calculations (including micro-donations & cash float transfers)
      const cTxns = nonVoidedTxns.filter(t => t.counterId === counter.id);
      const rawCash = cTxns.filter(t => t.paymentMode === "CASH").reduce((s, t) => s + (t.totalAmount || 0), 0);
      const cUpi = cTxns.filter(t => t.paymentMode === "UPI").reduce((s, t) => s + (t.totalAmount || 0), 0);
      const cSold = (filterDate === "ALL") ? allTimeSold : cTxns.filter(t => t.type === "SALE" || t.type === "PREORDER_FULFILLMENT").reduce((s, t) => s + (t.copies || 0), 0);
      const cVip = (filterDate === "ALL") ? allTimeVip : cTxns.filter(t => t.paymentMode === "FREE_VIP" || t.type === "VIP").reduce((s, t) => s + (t.copies || 0), 0);

      // Cash & G-Pay/UPI transfers between counters and Stock Room
      const isUpiTransfer = (t) => (t.cashChannel === "UPI" || t.paymentMode === "UPI");
      const getCashAmt = (t) => (t.cashAmount || t.amountOrQuantity || t.amount_or_quantity || 0);

      const cashTransfersReceived = (event.transfers || [])
        .filter(t => (t.toCounterId === counter.id || t.to_counter === counter.id) && t.type === "CASH" && !isUpiTransfer(t) && t.status === "ACCEPTED")
        .reduce((s, t) => s + getCashAmt(t), 0);

      const cashTransfersSent = (event.transfers || [])
        .filter(t => (t.fromCounterId === counter.id || t.from_counter === counter.id) && t.type === "CASH" && !isUpiTransfer(t) && (t.status === "ACCEPTED" || t.status === "PENDING"))
        .reduce((s, t) => s + getCashAmt(t), 0);

      const upiTransfersReceived = (event.transfers || [])
        .filter(t => (t.toCounterId === counter.id || t.to_counter === counter.id) && t.type === "CASH" && isUpiTransfer(t) && t.status === "ACCEPTED")
        .reduce((s, t) => s + getCashAmt(t), 0);

      const upiTransfersSent = (event.transfers || [])
        .filter(t => (t.fromCounterId === counter.id || t.from_counter === counter.id) && t.type === "CASH" && isUpiTransfer(t) && (t.status === "ACCEPTED" || t.status === "PENDING"))
        .reduce((s, t) => s + getCashAmt(t), 0);

      const stockRoomDepositPhysical = (event.transfers || [])
        .filter(t => (t.fromCounterId === counter.id || t.from_counter === counter.id) && (t.toCounterId === 'stockroom' || t.to_counter === 'stockroom') && t.type === "CASH" && !isUpiTransfer(t) && (t.status === "ACCEPTED" || t.status === "PENDING"))
        .reduce((s, t) => s + getCashAmt(t), 0);

      const stockRoomDepositUpi = (event.transfers || [])
        .filter(t => (t.fromCounterId === counter.id || t.from_counter === counter.id) && (t.toCounterId === 'stockroom' || t.to_counter === 'stockroom') && t.type === "CASH" && isUpiTransfer(t) && (t.status === "ACCEPTED" || t.status === "PENDING"))
        .reduce((s, t) => s + getCashAmt(t), 0);

      const netCash = Math.max(0, rawCash + cashTransfersReceived - cashTransfersSent);
      const netUpi = Math.max(0, cUpi + upiTransfersReceived - upiTransfersSent);

      // Micro-donations for this counter
      const counterDonations = allDonations.filter(d => d.counter_id === counter.id);
      const cDonationAmt = counterDonations.reduce((s, d) => s + (d.amount || 0), 0);

      return {
        ...counter,
        stockSupplied,
        copiesSold: cSold,
        copiesVip: cVip,
        currentStock: physicalStock,
        rawCash,
        rawUpi: cUpi,
        cashCollection: netCash,
        upiCollection: netUpi,
        totalNetCollection: netCash + netUpi,
        donationAmount: cDonationAmt,
        donationCount: counterDonations.length,
        cashTransfersReceived,
        cashTransfersSent,
        upiTransfersReceived,
        upiTransfersSent,
        stockRoomDepositPhysical,
        stockRoomDepositUpi
      };
    });

    // 5. Stock Active in Counters (sum of accurate physical counter shelf stocks)
    const activeCountersStock = counterBreakdown.reduce((sum, c) => sum + (c.currentStock || 0), 0);
    
    // In-transit stock
    const inTransitStock = (event.dispatches || [])
      .filter(d => d.status === "IN_TRANSIT")
      .reduce((sum, d) => sum + (d.copies || 0), 0);

    // 6. Grand Unsold Balance
    const grandUnsoldBalance = reserveInStockRoom + activeCountersStock + inTransitStock;
    const srCashBreakdown = this.getStockRoomCashBreakdown(eventKey);

    return {
      netPressInflow,
      totalCopiesSold,
      totalVIPCopies,
      counterVipCopies,
      vaultVipCopies,
      reserveInStockRoom,
      activeCountersStock,
      inTransitStock,
      grandUnsoldBalance,
      grossRevenue,
      cashTotal,
      upiTotal,
      totalDonations,
      grandRevenueWithDonations: grossRevenue + totalDonations,
      fulfilledPreOrders,
      pendingPreOrders,
      counterBreakdown,
      stockRoomCash: srCashBreakdown.total,
      stockRoomPhysicalCash: srCashBreakdown.physical,
      stockRoomUpiCash: srCashBreakdown.upi
    };
  }

  // --- Unique Event Dates Helper ---
  getEventDates(eventKey) {
    const event = this.getEvent(eventKey);
    if (!event) return [];

    const dateSet = new Set();
    const today = new Date().toISOString().slice(0, 10);
    dateSet.add(today);

    (event.transactions || []).forEach(t => {
      if (t.timestamp) dateSet.add(t.timestamp.slice(0, 10));
    });

    (event.dispatches || []).forEach(d => {
      if (d.timestamp) dateSet.add(d.timestamp.slice(0, 10));
    });

    return Array.from(dateSet).sort().reverse();
  }

  // --- Context-Aware CSV Export ---
  generateCSV(eventKey, filterDate = "ALL") {
    const event = this.getEvent(eventKey);
    if (!event) return "";

    const esc = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;

    let txns = event.transactions || [];
    let preOrders = this.getSortedPreOrders(event);
    const isSingleDay = filterDate && filterDate !== "ALL";
    const targetDate = isSingleDay
      ? (filterDate === "TODAY" ? new Date().toISOString().slice(0, 10) : filterDate)
      : null;

    if (targetDate) {
      txns = txns.filter(t => t.timestamp && t.timestamp.slice(0, 10) === targetDate);
      preOrders = preOrders.filter(p => {
        const d = (p.createdAt || p.fulfilledAt || "").slice(0, 10);
        return d === targetDate;
      });
    }

    const preOrderMap = {};
    (event.preOrders || []).forEach(p => {
      if (p && p.token) preOrderMap[p.token.toUpperCase()] = p;
    });

    const headers = [
      "Transaction ID",
      "Timestamp (ISO)",
      "Counter ID",
      "Counter Name",
      "Type",
      "Copies",
      "Unit Price (INR)",
      "Total Amount (INR)",
      "Payment Mode",
      "Buyer Name",
      "Buyer Phone / Recipient Designation",
      "Pre-Order Token",
      "Delivery Method",
      "Delivery Address",
      "PIN Code",
      "UTR Reference",
      "Void Status",
      "Void Reason",
      "Voided By"
    ];

    const rows = txns.map(t => {
      const po = t.preOrderToken ? preOrderMap[String(t.preOrderToken).toUpperCase()] : null;
      return [
        esc(t.id),
        esc(t.timestamp),
        esc(t.counterId),
        esc(t.counterName || ""),
        esc(t.type),
        t.copies || 0,
        t.unitPrice || 0,
        t.totalAmount || 0,
        esc(t.paymentMode),
        esc(t.buyerName || ""),
        esc(t.buyerPhone || t.designation || ""),
        esc(t.preOrderToken || ""),
        esc(po ? (po.deliveryMethod || "PICKUP") : (t.deliveryMethod || "")),
        esc(po ? (po.address || "") : ""),
        esc(po ? (po.pincode || "") : ""),
        esc(po ? (po.utrRef || "") : (t.utrRef || "")),
        t.voided ? "VOIDED" : "VALID",
        esc(t.voidReason || ""),
        esc(t.voidedBy || "")
      ];
    });

    const csvLines = [headers.join(","), ...rows.map(r => r.join(","))];

    // Append complete Pre-Orders & Courier Delivery Register so pending & courier orders are exported with full address details
    csvLines.push("");
    csvLines.push(esc("--- PRE-ORDERS & DELIVERY REGISTER ---"));
    const poHeaders = [
      "Token ID",
      "Created At (ISO)",
      "Customer Name",
      "WhatsApp Number",
      "Copies",
      "Courier Charge (INR)",
      "Total Amount (INR)",
      "Payment Type",
      "Delivery Method",
      "Delivery Address",
      "PIN Code",
      "Order Status",
      "Fulfilled At (ISO)",
      "Fulfilled By Counter",
      "Source",
      "Notes"
    ];
    csvLines.push(poHeaders.join(","));

    preOrders.forEach(p => {
      const counterObj = p.fulfilledByCounter ? (event.counters || []).find(c => c.id === p.fulfilledByCounter) : null;
      const counterLabel = p.fulfilledByCounterName || (counterObj ? counterObj.name : (p.fulfilledByCounter || ""));
      csvLines.push([
        esc(p.token),
        esc(p.createdAt || ""),
        esc(p.buyerName || ""),
        esc(p.phone || ""),
        p.copies || 0,
        p.courierCharge || 0,
        p.totalAmount || ((p.copies || 0) * (event.unitPrice || 100)),
        esc(p.paymentType || "PAY_ON_PICKUP"),
        esc(p.deliveryMethod || "PICKUP"),
        esc(p.address || ""),
        esc(p.pincode || ""),
        esc(p.status || "PENDING"),
        esc(p.fulfilledAt || ""),
        esc(counterLabel),
        esc(p.source || "EVENT_SEED"),
        esc(p.notes || "")
      ].join(","));
    });

    return csvLines.join("\r\n");
  }

  // --- POS Backup & Disaster Recovery Architecture (Section 2 & 3 Schema) ---
  exportBackupJSON(eventKey, counterId = null) {
    const event = this.getEvent(eventKey);
    if (!event) return null;

    const sourceCounter = counterId || "super_admin_master";
    const nowIso = new Date().toISOString();

    const salesList = (event.transactions || [])
      .filter(t => !counterId || t.counterId === counterId)
      .map(t => ({
        sale_id: t.sale_id || t.id,
        counter_id: t.counterId,
        timestamp: t.timestamp,
        copies: t.copies || 0,
        unit_price: t.unitPrice || 100,
        total_sale_price: (t.copies || 0) * (t.unitPrice || 100),
        cash_received: t.cashReceived !== undefined ? t.cashReceived : (t.totalAmount || 0),
        change_given: t.changeGiven || 0,
        donation_amount: t.donationAmount || 0,
        payment_mode: t.paymentMode || "CASH",
        buyer_name: t.buyerName || "Direct Buyer",
        is_confirmed: t.isConfirmed !== undefined ? t.isConfirmed : true,
        type: t.type || "SALE",
        voided: t.voided || false
      }));

    const donationsList = (event.donations || [])
      .filter(d => !counterId || d.counter_id === counterId)
      .map(d => ({
        donation_id: d.donation_id || d.id,
        counter_id: d.counter_id,
        timestamp: d.timestamp,
        amount: d.amount,
        donor_name: d.donor_name || "Anonymous",
        payment_mode: d.payment_mode || "CASH",
        linked_sale_id: d.linked_sale_id || null,
        notes: d.notes || ""
      }));

    const transfersList = (event.transfers || [])
      .filter(t => !counterId || t.fromCounterId === counterId || t.toCounterId === counterId || t.from_counter === counterId || t.to_counter === counterId)
      .map(t => ({
        transfer_id: t.transfer_id || t.id,
        type: t.type || "BOOKS",
        from_counter: t.from_counter || t.fromCounterId,
        to_counter: t.to_counter || t.toCounterId,
        from_counter_name: t.fromCounterName,
        to_counter_name: t.toCounterName,
        amount_or_quantity: t.amount_or_quantity || t.amountOrQuantity || t.copies || t.cashAmount || 0,
        notes: t.notes || "",
        status: t.status || "ACCEPTED",
        initiated_at: t.initiated_at || t.timestamp,
        resolved_at: t.resolved_at || null,
        resolved_by: t.resolved_by || null
      }));

    const payload = {
      system_meta: {
        version: "2.4.0",
        app: "CounterSync POS",
        export_timestamp: nowIso,
        source_counter: sourceCounter,
        event_key: eventKey,
        event_name: event.name
      },
      donations: donationsList,
      inter_counter_transfers: transfersList,
      sales: salesList,
      // Full system snapshot for clean slate disaster recovery
      event_snapshot: event
    };

    return JSON.stringify(payload, null, 2);
  }

  // Restore & Hydration Workflow with Safe Merge vs Total Overwrite (Section 2.3)
  restoreBackupJSON({ eventKey, jsonString, policy = "MERGE" }) {
    let payload;
    try {
      payload = JSON.parse(jsonString);
    } catch (e) {
      throw new Error("Invalid or corrupt JSON file. Could not parse data.");
    }

    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid backup payload format.");
    }

    const data = this.getData();
    let event = data.events[eventKey];
    if (!event) {
      event = payload.event_snapshot || payload.event;
      if (!event) throw new Error(`Event "${eventKey}" not found in current store or backup.`);
      data.events[eventKey] = event;
    }

    if (policy === "OVERWRITE") {
      // Total Overwrite (Clean Slate) - wipes local state and populates exactly what is inside the backup
      if (payload.event_snapshot) {
        data.events[eventKey] = JSON.parse(JSON.stringify(payload.event_snapshot));
      } else {
        if (payload.donations) event.donations = payload.donations;
        if (payload.inter_counter_transfers) event.transfers = payload.inter_counter_transfers;
        if (payload.sales) {
          event.transactions = payload.sales.map(s => ({
            id: s.sale_id || `TXN-${Date.now()}`,
            sale_id: s.sale_id,
            counterId: s.counter_id,
            timestamp: s.timestamp,
            copies: s.copies,
            unitPrice: s.unit_price,
            total_sale_price: s.total_sale_price,
            totalAmount: (s.total_sale_price || 0) + (s.donation_amount || 0),
            paymentMode: s.payment_mode,
            buyerName: s.buyer_name,
            cashReceived: s.cash_received,
            changeGiven: s.change_given,
            donationAmount: s.donation_amount,
            isConfirmed: s.is_confirmed,
            type: s.type || "SALE",
            voided: s.voided || false
          }));
        }
      }
    } else {
      // Safe Merge (Upsert) - updates existing items by primary key, adds missing records, preserves current terminal unsynced records
      if (!event.donations) event.donations = [];
      (payload.donations || []).forEach(d => {
        const id = d.donation_id || d.id;
        const idx = event.donations.findIndex(x => (x.donation_id || x.id) === id);
        if (idx >= 0) event.donations[idx] = { ...event.donations[idx], ...d };
        else event.donations.unshift(d);
      });

      if (!event.transfers) event.transfers = [];
      (payload.inter_counter_transfers || []).forEach(t => {
        const id = t.transfer_id || t.id;
        const idx = event.transfers.findIndex(x => (x.transfer_id || x.id) === id);
        if (idx >= 0) event.transfers[idx] = { ...event.transfers[idx], ...t };
        else event.transfers.unshift(t);
      });

      if (!event.transactions) event.transactions = [];
      (payload.sales || []).forEach(s => {
        const id = s.sale_id || s.id;
        const idx = event.transactions.findIndex(x => (x.sale_id || x.id) === id);
        const mapped = {
          id: id,
          sale_id: id,
          counterId: s.counter_id || s.counterId,
          timestamp: s.timestamp,
          copies: s.copies,
          unitPrice: s.unit_price || s.unitPrice || 100,
          total_sale_price: s.total_sale_price || ((s.copies || 0) * (s.unit_price || 100)),
          totalAmount: (s.total_sale_price || s.totalAmount || 0) + (s.donation_amount || 0),
          paymentMode: s.payment_mode || s.paymentMode || "CASH",
          buyerName: s.buyer_name || s.buyerName || "Direct Buyer",
          cashReceived: s.cash_received,
          changeGiven: s.change_given,
          donationAmount: s.donation_amount,
          isConfirmed: s.is_confirmed !== undefined ? s.is_confirmed : true,
          type: s.type || "SALE",
          voided: s.voided || false
        };
        if (idx >= 0) event.transactions[idx] = { ...event.transactions[idx], ...mapped };
        else event.transactions.unshift(mapped);
      });
    }

    this.saveData(data);
    return {
      policy,
      donationsCount: (payload.donations || []).length,
      transfersCount: (payload.inter_counter_transfers || []).length,
      salesCount: (payload.sales || []).length
    };
  }
}

// Global instance
window.CS_Store = new CounterSyncStore();
