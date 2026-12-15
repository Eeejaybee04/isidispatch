// Minimal fake of the Google Maps JS API used by MapPicker.
export const FAKE_GOOGLE = () => {
  const listeners = (o) => { o._l = {}; o.addListener = (ev, fn) => { (o._l[ev] ||= []).push(fn); return { remove() {} }; }; };
  class LatLng { constructor(lat, lng) { this._lat = lat; this._lng = lng; } lat() { return this._lat; } lng() { return this._lng; } }
  class Map { constructor(el, o) { listeners(this); this.el = el; this.c = o.center; this.type = o.mapTypeId; window.__fakeMap = this;
      el.style.background = 'repeating-linear-gradient(45deg,#3a4a3f,#3a4a3f 12px,#4b5d50 12px,#4b5d50 24px)'; setTimeout(() => this._idle(), 0); }
    _idle() { (this._l.idle || []).forEach((f) => f()); }
    getCenter() { return new LatLng(this.c.lat, this.c.lng); }
    setCenter(c) { this.c = c; setTimeout(() => this._idle(), 0); } panTo(c) { this.c = c; setTimeout(() => this._idle(), 0); }
    setZoom() {} fitBounds() { setTimeout(() => this._idle(), 0); } setMapTypeId(t) { this.type = t; } }
  class Marker { constructor(o) { this.o = o; (window.__markers ||= []).push(this); } setMap(m) { if (!m) this.removed = true; } setPosition() {} addListener() {} }
  class Polyline { constructor(o) { this.o = o; (window.__lines ||= []).push(this); } setMap(m) { if (!m) this.removed = true; } }
  class LatLngBounds { extend() {} }
  class Geocoder { async geocode(req) {
      if (req.location) return { results: [{ types: ['route'], formatted_address: `Pinned street ${req.location.lat.toFixed(3)}, Port Moresby, Papua New Guinea` }] };
      return { results: [{ formatted_address: `${req.address}, Port Moresby, Papua New Guinea`, geometry: { location: new LatLng(-9.47, 147.20) } }] }; } }
  class Size { constructor(w, h) { this.width = w; this.height = h; } }
  class Point { constructor(x, y) { this.x = x; this.y = y; } }
  window.google = { maps: { Map, Marker, LatLngBounds, Geocoder, LatLng, Polyline, Size, Point, SymbolPath: { CIRCLE: 0, FORWARD_CLOSED_ARROW: 1 } } };
  window.__fakePan = (lat, lng) => window.__fakeMap.panTo({ lat, lng });
};
