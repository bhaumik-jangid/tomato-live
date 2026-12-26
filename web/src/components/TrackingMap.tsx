import L from 'leaflet';
import { useEffect, useMemo, useRef } from 'react';
import { MapContainer, Marker, Popup, TileLayer, useMap } from 'react-leaflet';
import type { LatLng } from '../api/types';

function makeLabelPin(label: string, color: string): L.DivIcon {
  return L.divIcon({
    className: '',
    html: `<div class="pin-label" style="background:${color};">${label}</div>`,
    iconSize: [0, 0],
    iconAnchor: [0, 0],
    popupAnchor: [0, -16],
  });
}

function FitBoundsOnce({
  drop,
  restaurantLocation,
  riderLocation,
}: {
  drop: LatLng;
  restaurantLocation: LatLng | null;
  riderLocation: LatLng | null;
}) {
  const map = useMap();
  const hasFittedInitialRef = useRef(false);
  const hasFittedWithRiderRef = useRef(false);

  useEffect(() => {
    const points: LatLng[] = [drop];
    if (restaurantLocation) points.push(restaurantLocation);
    if (riderLocation) points.push(riderLocation);

    const fit = () => {
      if (points.length === 1) {
        const only = points[0];
        if (only) map.setView([only.lat, only.lng], 14);
        return;
      }
      const bounds = L.latLngBounds(points.map((p) => [p.lat, p.lng] as [number, number]));
      map.fitBounds(bounds, { padding: [48, 48], maxZoom: 15 });
    };

    if (!hasFittedInitialRef.current) {
      hasFittedInitialRef.current = true;
      if (riderLocation) {
        hasFittedWithRiderRef.current = true;
      }
      fit();
      return;
    }

    // If the rider had no position at first load, fit once more when the rider first appears.
    if (riderLocation && !hasFittedWithRiderRef.current) {
      hasFittedWithRiderRef.current = true;
      fit();
    }
  }, [map, drop, restaurantLocation, riderLocation]);

  return null;
}

export function TrackingMap({
  drop,
  restaurantLocation,
  riderLocation,
}: {
  drop: LatLng;
  restaurantLocation: LatLng | null;
  riderLocation: LatLng | null;
}) {
  const restaurantIcon = useMemo(() => makeLabelPin('Restaurant', '#b45309'), []);
  const dropIcon = useMemo(() => makeLabelPin('Drop', '#15803d'), []);
  const riderIcon = useMemo(() => makeLabelPin('Rider', '#d93f2b'), []);

  return (
    <div className="map-container">
      <MapContainer
        center={[drop.lat, drop.lng]}
        zoom={14}
        style={{ height: '100%', width: '100%' }}
        scrollWheelZoom
      >
        <TileLayer
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        />
        <FitBoundsOnce
          drop={drop}
          restaurantLocation={restaurantLocation}
          riderLocation={riderLocation}
        />
        {restaurantLocation && (
          <Marker position={[restaurantLocation.lat, restaurantLocation.lng]} icon={restaurantIcon}>
            <Popup>Restaurant pickup</Popup>
          </Marker>
        )}
        <Marker position={[drop.lat, drop.lng]} icon={dropIcon}>
          <Popup>Your drop location</Popup>
        </Marker>
        {riderLocation && (
          <Marker position={[riderLocation.lat, riderLocation.lng]} icon={riderIcon}>
            <Popup>Rider (live)</Popup>
          </Marker>
        )}
      </MapContainer>
    </div>
  );
}
