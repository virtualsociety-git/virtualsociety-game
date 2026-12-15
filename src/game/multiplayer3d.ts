import * as THREE from 'three';
import { ToyTruckRig, createToyTruckMesh } from './meshes';
import { TopperId, VehicleId } from './types';
import { RemotePlayerState } from '../web3/types';

function createNameplateTexture(
  label: string,
  accentColor: string,
  verified: boolean,
  emote?: string | null,
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 144;
  const ctx = canvas.getContext('2d')!;

  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // Optional floating 3D emote bubble above nameplate
  if (emote) {
    ctx.save();
    ctx.fillStyle = 'rgba(11, 17, 32, 0.92)';
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.roundRect(216, 4, 80, 56, 18);
    ctx.fill();
    ctx.stroke();
    ctx.font = '34px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(emote, 256, 34);
    ctx.restore();
  }

  // Nameplate bar
  const display = label.length > 26 ? `${label.slice(0, 24)}…` : label;
  ctx.font = '700 28px "Chakra Petch", "Plus Jakarta Sans", sans-serif';
  const textWidth = ctx.measureText(display).width;
  const badgeW = verified ? 34 : 0;
  const boxW = Math.min(488, Math.max(170, textWidth + 44 + badgeW));
  const boxX = (canvas.width - boxW) * 0.5;
  const boxY = 72;
  const boxH = 58;

  ctx.fillStyle = 'rgba(8, 13, 26, 0.92)';
  ctx.strokeStyle = verified ? '#22d3ee' : accentColor;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect(boxX, boxY, boxW, boxH, 14);
  ctx.fill();
  ctx.stroke();

  // Verified emerald/cyan dot-free shield check
  let textStartX = canvas.width * 0.5;
  if (verified) {
    const cx = boxX + 28;
    const cy = boxY + boxH * 0.5;
    ctx.fillStyle = '#10b981';
    ctx.beginPath();
    ctx.arc(cx, cy, 12, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#04121d';
    ctx.lineWidth = 3.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(cx - 5, cy);
    ctx.lineTo(cx - 1.5, cy + 4);
    ctx.lineTo(cx + 5.5, cy - 4);
    ctx.stroke();
    textStartX = canvas.width * 0.5 + 14;
  }

  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(display, textStartX, boxY + boxH * 0.5 + 1);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export function createNameplateSprite(
  label: string,
  accentColor: string,
  verified: boolean,
  emote?: string | null,
): THREE.Sprite {
  const tex = createNameplateTexture(label, accentColor, verified, emote);
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(3.8, 1.08, 1);
  sprite.position.set(0, 2.35, 0);
  sprite.renderOrder = 15;
  return sprite;
}

export function updateNameplateSprite(
  sprite: THREE.Sprite,
  label: string,
  accentColor: string,
  verified: boolean,
  emote?: string | null,
) {
  const mat = sprite.material as THREE.SpriteMaterial;
  const oldMap = mat.map;
  mat.map = createNameplateTexture(label, accentColor, verified, emote);
  mat.needsUpdate = true;
  oldMap?.dispose();
}

export function createUnderglowRing(colorHex: string): THREE.Mesh {
  const geo = new THREE.RingGeometry(0.92, 1.28, 28);
  geo.rotateX(-Math.PI / 2);
  const mat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(colorHex),
    transparent: true,
    opacity: 0.42,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.y = 0.04;
  mesh.renderOrder = 2;
  return mesh;
}

interface RemoteRigEntry {
  id: string;
  truck: ToyTruckRig;
  nameplate: THREE.Sprite;
  underglow: THREE.Mesh;
  vehicleId: VehicleId;
  topperId: TopperId;
  lastLabelKey: string;
  curX: number;
  curY: number;
  curZ: number;
  curYaw: number;
  wheelDist: number;
}

export class RemotePlayerRigManager {
  private readonly rigs = new Map<string, RemoteRigEntry>();
  private readonly group = new THREE.Group();

  constructor(
    scene: THREE.Scene,
    private readonly shadowTex: THREE.CanvasTexture,
    private readonly clayBump: THREE.CanvasTexture,
  ) {
    scene.add(this.group);
  }

  public syncAndStep(
    remotePlayers: Map<string, RemotePlayerState>,
    currentRoomLevel: number,
    dt: number,
    visualClock: number,
  ) {
    const now = Date.now();
    const seenIds = new Set<string>();

    for (const player of remotePlayers.values()) {
      if (player.roomLevel !== currentRoomLevel) continue;
      seenIds.add(player.id);

      const activeEmote =
        player.emote && (player.emoteExpiresAt ?? 0) > now ? player.emote : null;
      const labelKey = `${player.displayName}|${player.domainVerified ? 1 : 0}|${activeEmote ?? ''}`;

      let entry = this.rigs.get(player.id);
      if (!entry) {
        const veh = player.vehicleId || VehicleId.ClassicVan;
        const top = player.topperId || TopperId.Beacon;
        const truck = createToyTruckMesh(this.shadowTex, this.clayBump, 6, veh, top);
        truck.headlightCones.visible = true;
        const nameplate = createNameplateSprite(
          player.displayName,
          player.accentColor,
          player.domainVerified,
          activeEmote,
        );
        const underglow = createUnderglowRing(
          player.domainVerified ? '#22d3ee' : player.accentColor,
        );
        underglow.visible = player.domainVerified;
        truck.root.add(nameplate);
        truck.root.add(underglow);
        truck.root.position.set(player.x, 0.24 + player.y, player.z);
        truck.root.rotation.y = player.yaw;
        this.group.add(truck.root);

        entry = {
          id: player.id,
          truck,
          nameplate,
          underglow,
          vehicleId: veh,
          topperId: top,
          lastLabelKey: labelKey,
          curX: player.x,
          curY: player.y,
          curZ: player.z,
          curYaw: player.yaw,
          wheelDist: 0,
        };
        this.rigs.set(player.id, entry);
      }

      // Sync vehicle/topper cosmetic swaps
      if (player.vehicleId && entry.vehicleId !== player.vehicleId) {
        entry.vehicleId = player.vehicleId;
        entry.truck.setVehicleStyle(player.vehicleId);
      }
      if (player.topperId && entry.topperId !== player.topperId) {
        entry.topperId = player.topperId;
        entry.truck.setTopper(player.topperId);
      }

      // Update nameplate texture only when label or emote changes
      if (entry.lastLabelKey !== labelKey) {
        entry.lastLabelKey = labelKey;
        updateNameplateSprite(
          entry.nameplate,
          player.displayName,
          player.accentColor,
          player.domainVerified,
          activeEmote,
        );
      }

      // Smooth exponential damping for silky 60fps remote movement
      const smooth = 1 - Math.exp(-12 * dt);
      const distSq =
        (player.x - entry.curX) ** 2 + (player.z - entry.curZ) ** 2;
      if (distSq > 400) {
        entry.curX = player.x;
        entry.curY = player.y;
        entry.curZ = player.z;
        entry.curYaw = player.yaw;
      } else {
        entry.curX += (player.x - entry.curX) * smooth;
        entry.curY += (player.y - entry.curY) * smooth;
        entry.curZ += (player.z - entry.curZ) * smooth;
        let diff = player.yaw - entry.curYaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        entry.curYaw += diff * smooth;
      }

      entry.truck.root.position.set(entry.curX, 0.24 + entry.curY, entry.curZ);
      entry.truck.root.rotation.y = entry.curYaw;

      entry.wheelDist += player.speed * dt;
      for (const w of entry.truck.wheels) {
        w.rotation.x = entry.wheelDist * 3.1;
      }
      entry.truck.topperPivot.rotation.y = Math.sin(visualClock * 2.4) * 0.16;
      if (entry.underglow.visible) {
        const pulse = 0.96 + Math.sin(visualClock * 4.2) * 0.06;
        entry.underglow.scale.set(pulse, 1, pulse);
      }
    }

    // Remove players who left or switched district rooms
    for (const [id, entry] of this.rigs.entries()) {
      if (!seenIds.has(id)) {
        this.disposeEntry(entry);
        this.rigs.delete(id);
      }
    }
  }

  private disposeEntry(entry: RemoteRigEntry) {
    this.group.remove(entry.truck.root);
    for (const bodyMat of entry.truck.bodyMaterials) {
      bodyMat.dispose();
    }
    entry.truck.taillightMat.dispose();
    const mat = entry.nameplate.material as THREE.SpriteMaterial;
    mat.map?.dispose();
    mat.dispose();
    entry.underglow.geometry.dispose();
    (entry.underglow.material as THREE.Material).dispose();
  }

  public disposeAll(scene: THREE.Scene) {
    for (const entry of this.rigs.values()) {
      this.disposeEntry(entry);
    }
    this.rigs.clear();
    scene.remove(this.group);
  }
}
