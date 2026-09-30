import { useEffect } from "react";
import {
  MapContainer,
  TileLayer,
  Marker,
  Polyline,
  useMap,
} from "react-leaflet";
import L from "leaflet";
import { decodePolyline } from "../services/polyline.js";
import "leaflet/dist/leaflet.css";

// Fix Leaflet's default marker icons when used with Vite.
const createMarkerIcon = (color) =>
  L.divIcon({
    className: "sarthi-map-marker",
    html: `
      <div
        style="
          width: 18px;
          height: 18px;
          background: ${color};
          border: 3px solid white;
          border-radius: 50%;
          box-shadow: 0 2px 8px rgba(0,0,0,0.35);
        "
      ></div>
    `,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  });

// Marker colors follow the Sarthi identity: gold-light for the user,
// warm amber for the destination. Styling only — no behavior here.
const userIcon = createMarkerIcon("#F5C65A");
const destinationIcon = createMarkerIcon("#F0A52B");

function MapUpdater({ position, destination }) {
  const map = useMap();

  useEffect(() => {
    if (!position) return;

    map.setView([position.lat, position.lng], map.getZoom(), {
      animate: true,
    });
  }, [position, map]);

  useEffect(() => {
    if (!position || !destination) return;

    const bounds = L.latLngBounds(
      [position.lat, position.lng],
      [destination.lat, destination.lng]
    );

    map.fitBounds(bounds, {
      padding: [50, 50],
      maxZoom: 17,
    });
  }, [position, destination, map]);

  return null;
}

export default function SarthiMap({
  position = null,
  destination = null,
  route = [],
  className = "",
}) {
  /* No fabricated map center: without a real GPS fix or destination there
   * is nothing truthful to show, so the caller renders a waiting state.
   */
  const fallbackCenter = position
    ? [position.lat, position.lng]
    : destination
    ? [destination.lat, destination.lng]
    : null;

  /*
   * The route geometry may be:
   * - an array of {lat,lng} objects or [lat,lng] pairs (mock providers),
   * - a provider-encoded polyline string (real providers like ORS).
   * Both decode into [lat,lng] pairs for Leaflet. A single coordinate
   * convention ({lat,lng}) exists everywhere else; conversion to Leaflet's
   * pair form happens only here, at the rendering boundary.
   */
  const routePoints = (
    typeof route === "string" ? decodePolyline(route) : route
  )
    .map((point) => {
      if (Array.isArray(point)) {
        return point;
      }

      if (
        point &&
        typeof point.lat === "number" &&
        typeof point.lng === "number"
      ) {
        return [point.lat, point.lng];
      }

      return null;
    })
    .filter(Boolean);

  if (!fallbackCenter) {
    return (
      <div className={`sarthi-map ${className}`}>
        <div className="sarthi-map-waiting">Waiting for GPS…</div>
      </div>
    );
  }

  return (
    <div className={`sarthi-map ${className}`}>
      <MapContainer
        center={fallbackCenter}
        zoom={16}
        scrollWheelZoom={true}
        zoomControl={true}
        style={{
          width: "100%",
          height: "100%",
          minHeight: "320px",
        }}
      >
        <TileLayer
          attribution='&copy; OpenStreetMap contributors'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />

        <MapUpdater
          position={position}
          destination={destination}
        />

        {position && (
          <Marker
            position={[position.lat, position.lng]}
            icon={userIcon}
          />
        )}

        {destination && (
          <Marker
            position={[destination.lat, destination.lng]}
            icon={destinationIcon}
          />
        )}

        {routePoints.length >= 2 && (
          <Polyline
            positions={routePoints}
            pathOptions={{
              color: "#E0A83A",
              weight: 6,
              opacity: 0.9,
            }}
          />
        )}
      </MapContainer>
    </div>
  );
}