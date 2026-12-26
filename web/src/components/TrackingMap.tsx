import L from 'leaflet';
import { useEffect, useMemo } from 'react';
import { MapContainer, Marker, Popup, TileLayer, useMap } from 'react-leaflet';
import type { LatLng } from '../api/types';

function makePin(label: string, color: string): L.DivIcon {
  return L.divIcon({
    className: '',
    html: `<div class="pin-icon" style="width:28px;height:28px;background:${color};">${label}</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
    popupAnchor: [0, -14],
  });
}

function FitBounds({ points }: { points: LatLng[] }) {
  const map = useMap();
  const key = points.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).join('|');

  useEffect(() => {
    if (points.length === 0) return;
    if (points.length === 1) {
      const only = points[0];
      if (only) map.setView([only.lat, only.lng], 14);
      return;
    }
    const bounds = L.latLngBounds(points.map((p) => [p.lat, p.lng] as [number, number]));
    map.fitBounds(bounds, { padding: [40, 40], maxZoom: 15 });
  }, [map, key]);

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
  const restaurantIcon = useMemo(() => makePin('R', '#b45309'), []);
  const dropIcon = useMemo(() => makePin('D', '#15803d'), []);
  const riderIcon = useMemo(() => makePin('B', '#d93f2b'), []);

  const points: LatLng[] = [drop];
  if (restaurantLocation) points.push(restaurantLocation);
  if (riderLocation) points.push(riderLocation);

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
        <FitBounds points={points} />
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
