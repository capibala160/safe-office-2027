'use strict';

(function () {
  const initialAngle = -0.58;
  const particleColors = ['#baf4ff', '#5de0ff', '#8e9dff'];
  const particleLimit = 96;
  const floor = [
    [-6, -4, 0, 0.5, '#d5e2ee', '开放工位'],
    [0, -4, 6, 0.5, '#c9e2dc', '会议室'],
    [-6, 0.5, 0, 4, '#e2d9e8', '休息区'],
    [0, 0.5, 6, 2.65, '#ebdbca', '前台'],
    [2.45, 2.65, 6, 4, '#ebdbca'],
    [0, 2.65, 2.45, 4, '#d9e7ef', '卫生间'],
  ];
  const zoneLabels = [
    ['开放工位', -3.3, -3.1, 1.22, '#6289af'],
    ['会议室', 3.25, -2.4, 1.36, '#4c8d83'],
    ['休息区', -4.66, 2.54, 1.22, '#8f72ac'],
    ['前台', 3.76, 2.23, 1.48, '#b98963'],
    ['卫生间', 1.23, 3.44, 1.6, '#6e8da1'],
  ];

  function box(xPos, zPos, bottom, width, length, height, sides, corner = 0) {
    return { xPos, zPos, bottom, width, length, height, sides, corner };
  }

  function taperedPrism(from, to, fromRadius, toRadius, sides) {
    return { from, to, fromRadius, toRadius, sides };
  }

  const white = ['#ffffff', '#dbe5f0', '#bdccdf'];
  const wood = ['#e7c399', '#cda274', '#b48760'];
  const steel = ['#718aad', '#4c668a', '#344c6a'];
  const screen = ['#b8e9ff', '#4076ab', '#244765'];
  const greenery = ['#68c8a5', '#309981', '#257466'];
  const glass = ['#d3f8f7', '#a9dcd9', '#86bbb8'];
  const meal = ['#ffe19b', '#e9a65a', '#bd763b'];
  const restroom = { xPos: 1.23, approachZ: 0.95, doorZ: 2.7, walkSeconds: 1.65 };
  const partition = ['#dbe9f1', '#9cb4c5', '#718da1'];
  const upholstery = ['#d3c5e0', '#a59aba', '#82759d'];
  const teal = ['#7bb9ad', '#4c8d83', '#346b65'];
  const metal = ['#d7e3eb', '#879eaf', '#627d91'];
  const floorDetails = [
    [-5.7, -3.75, -1.55, -0.22, '#bacbdc'],
    [1.95, -3.47, 4.53, -1.12, '#9ec5ba'],
    [-5.8, 1.22, -3.24, 3.28, '#c7bad8'],
    [-3.05, 1.9, -1.27, 3.37, '#d2c4df'],
    [2.59, 1.57, 4.76, 2.86, '#d5baa3'],
    [3.01, 2.94, 5.05, 3.81, '#dfc6ae'],
    [0.23, -2.93, 1.33, -1.35, '#b7d5ca'],
    [-1.15, -3.68, -0.4, 3.65, '#f0f4f7'],
    [0.05, -0.72, 5.72, 0.47, '#e8efee'],
    [0.8, 0.51, 1.66, 2.65, '#e8eef2'],
  ];
  for (let column = 0; column < 7; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      const x = 0.04 + column * 0.34;
      const z = 2.69 + row * 0.32;
      floorDetails.push([x, z, x + 0.32, z + 0.30, (column + row) % 2 ? '#e8f0f5' : '#c9dbe7']);
    }
  }
  const furniture = [
    box(-3.02, -3.9, 0, 5.78, 0.11, 0.28, metal),
    box(2.98, -3.9, 0, 5.78, 0.11, 0.28, metal),
    box(-5.88, -0.22, 0, 0.12, 7.4, 0.28, metal),
    box(5.89, -0.22, 0, 0.12, 7.4, 0.28, metal),
    box(-5.6, -1.73, 0, 0.4, 1.55, 0.62, white),
    box(-5.6, -1.73, 0.62, 0.43, 1.6, 0.045, wood),
    box(-4.69, 0.16, 0, 1.7, 0.48, 0.45, white),
    box(-4.69, 0.16, 0.45, 1.75, 0.54, 0.05, wood),
    box(-5.05, 0.15, 0.50, 0.27, 0.30, 0.19, teal),
    box(-4.67, 0.16, 0.50, 0.30, 0.30, 0.22, partition),
    box(-4.30, 0.16, 0.50, 0.25, 0.29, 0.14, teal),
    box(-1.54, -0.49, 0, 0.56, 0.51, 0.59, white),
    box(-1.54, -0.49, 0.59, 0.59, 0.54, 0.16, steel),
    box(-1.54, -0.54, 0.75, 0.43, 0.34, 0.05, white),
    box(-1.54, -0.26, 0.40, 0.45, 0.09, 0.06, partition),
    box(3.25, -2.35, 0, 0.36, 0.72, 0.69, steel),
    box(3.25, -2.35, 0.69, 2.45, 1.05, 0.13, white, 0.14),
    box(5.64, -2.1, 0, 0.12, 1.7, 1.05, glass),
    box(3.2, -3.78, 0, 2.45, 0.12, 1.12, glass),
    box(3.2, -3.65, 0.58, 1.55, 0.12, 0.42, screen),
    box(3.25, -2.35, 0.82, 1.54, 0.31, 0.025, teal),
    box(3.25, -2.42, 0.85, 0.37, 0.24, 0.035, steel),
    box(3.25, -2.53, 0.885, 0.37, 0.045, 0.23, screen),
    box(0.63, -2.26, 0, 0.55, 1.34, 0.48, teal),
    box(0.63, -2.26, 0.48, 0.59, 1.39, 0.06, white),
    box(0.63, -2.63, 0.54, 0.28, 0.27, 0.13, partition),
    box(0.63, -2.27, 0.54, 0.16, 0.18, 0.10, steel),
    box(0.63, -1.99, 0.54, 0.13, 0.16, 0.10, white),
    box(1.27, -3.40, 0, 0.9, 0.16, 0.11, metal),
    box(1.27, -3.40, 0.1, 0.096, 0.12, 1.08, metal),
    box(1.27, -3.40, 0.60, 1.05, 0.13, 0.62, metal),
    box(1.27, -3.31, 0.65, 0.96, 0.06, 0.52, white),
    box(1.15, -3.27, 0.85, 0.41, 0.018, 0.026, teal),
    box(1.07, -3.27, 0.75, 0.24, 0.018, 0.026, teal),
    box(-4.56, 2.7, 0, 2.15, 0.74, 0.37, upholstery, 0.10),
    box(-4.56, 3.02, 0.37, 2.15, 0.18, 0.32, upholstery, 0.05),
    box(-5.59, 2.72, 0.35, 0.15, 0.64, 0.2, upholstery),
    box(-3.54, 2.72, 0.35, 0.15, 0.64, 0.2, upholstery),
    box(-4.48, 1.6, 0.30, 1.15, 0.47, 0.06, white, 0.12),
    box(-4.87, 1.6, 0, 0.09, 0.26, 0.30, metal),
    box(-4.09, 1.6, 0, 0.09, 0.26, 0.30, metal),
    box(-4.67, 1.6, 0.36, 0.32, 0.21, 0.035, teal),
    box(-4.23, 1.62, 0.36, 0.11, 0.12, 0.11, white),
    box(-2.34, 0.96, 0, 1.52, 0.53, 0.63, upholstery),
    box(-2.34, 0.96, 0.63, 1.6, 0.57, 0.07, white),
    box(-2.83, 0.95, 0.7, 0.32, 0.31, 0.28, steel),
    box(-2.83, 0.92, 0.98, 0.24, 0.24, 0.07, partition),
    box(-2.42, 0.95, 0.7, 0.18, 0.16, 0.16, teal),
    box(-2.16, 0.95, 0.7, 0.16, 0.15, 0.13, white),
    box(-1.87, 0.96, 0.7, 0.25, 0.26, 0.11, wood),
    box(3.6, 2.2, 0, 2.15, 0.66, 0.95, teal),
    box(3.6, 2.55, 0.12, 1.96, 0.06, 0.67, wood),
    box(3.6, 2.59, 0.79, 1.96, 0.045, 0.043, white),
    box(3.6, 2.2, 0.95, 2.25, 0.72, 0.11, white, 0.07),
    box(3.75, 2.24, 1.06, 0.48, 0.14, 0.29, screen),
    box(2.93, 2.23, 1.06, 0.29, 0.2, 0.03, teal),
    box(4.78, 3.43, 0, 0.39, 0.36, 0.37, wood),
    box(4.78, 3.43, 0.37, 0.44, 0.41, 0.059, white),
    box(4.78, 3.43, 0.43, 0.25, 0.21, 0.029, teal),
    box(-2.16, 2.65, 0, 0.28, 0.54, 0.61, steel),
    box(-2.16, 2.65, 0.61, 1.66, 1.05, 0.12, wood, 0.12),
    box(0.18, 3.25, 0, 0.12, 1.1, 1.45, partition),
    box(2.28, 3.25, 0, 0.12, 1.1, 1.45, partition),
    box(1.23, 3.77, 0, 2.22, 0.12, 1.45, partition),
    box(0.51, 2.73, 0, 0.78, 0.12, 1.45, partition),
    box(1.95, 2.73, 0, 0.78, 0.12, 1.45, partition),
    box(1.23, 2.73, 1.25, 0.66, 0.12, 0.2, partition),
    box(1.34, 3.38, 0, 0.12, 0.7, 1.45, partition),
    box(1.23, 3.55, 1.45, 2.28, 0.66, 0.08, white),
    box(0.49, 3.02, 0.5, 0.51, 0.44, 0.13, teal),
    box(0.49, 3.03, 0.63, 0.44, 0.39, 0.043, white),
    box(0.49, 3.13, 0.675, 0.055, 0.07, 0.1, metal),
    box(1.72, 3.25, 0.12, 0.57, 0.08, 1.06, teal),
    box(1.91, 3.2, 0.66, 0.08, 0.055, 0.035, metal),
  ];

  for (const xPos of [3.43, 4.13]) {
    furniture.push(
      box(xPos, 3.47, 0, 0.46, 0.42, 0.28, wood),
      box(xPos, 3.47, 0.28, 0.58, 0.53, 0.14, teal, 0.07),
      box(xPos, 3.70, 0.42, 0.58, 0.12, 0.31, teal, 0.04),
      box(xPos - 0.25, 3.47, 0.42, 0.08, 0.41, 0.15, teal),
      box(xPos + 0.25, 3.47, 0.42, 0.08, 0.41, 0.15, teal),
    );
  }

  for (const xPos of [-4.65, -2.75, -0.85, 1.05, 2.95, 4.85]) {
    furniture.push(
      box(xPos, -3.9, 0.28, 1.79, 0.075, 0.45, glass),
      box(xPos, -3.9, 0.73, 1.86, 0.11, 0.045, metal),
    );
  }

  for (const xPos of [-2.61, -1.71]) {
    for (const zPos of [1.86, 3.44]) {
      furniture.push(box(xPos, zPos, 0, 0.42, 0.41, 0.45, steel));
    }
  }

  for (const deskX of [-4.3, -2.55]) {
    for (const deskZ of [-2.9, -1.35]) {
      furniture.push(
        box(deskX - 0.46, deskZ, 0, 0.12, 0.6, 0.68, steel),
        box(deskX + 0.46, deskZ, 0, 0.12, 0.6, 0.68, steel),
        box(deskX, deskZ, 0.68, 1.16, 0.76, 0.12, wood, 0.06),
        box(deskX, deskZ - 0.23, 0.8, 0.51, 0.12, 0.31, screen),
        box(deskX, deskZ + 0.17, 0.8, 0.35, 0.18, 0.028, steel),
        box(deskX + 0.43, deskZ + 0.03, 0.8, 0.11, 0.17, 0.045, white),
        box(deskX, deskZ + 0.65, 0, 0.32, 0.32, 0.33, steel),
        box(deskX, deskZ + 0.65, 0.33, 0.44, 0.42, 0.12, teal, 0.08),
        box(deskX, deskZ + 0.84, 0.45, 0.43, 0.085, 0.29, teal, 0.03),
      );
    }
  }

  for (const chairX of [2.5, 3.25, 4]) {
    for (const chairZ of [-3.13, -1.56]) {
      furniture.push(box(chairX, chairZ, 0, 0.43, 0.4, 0.5, steel));
      furniture.push(box(chairX, chairZ + (chairZ < -2 ? -0.17 : 0.17), 0.50, 0.43, 0.085, 0.29, teal));
    }
  }

  for (const [plantX, plantZ] of [[-5.52, -3.45], [-5.42, 3.56], [5.33, 3.4], [5.3, -3.47], [-0.37, 3.56]]) {
    furniture.push(
      taperedPrism([plantX, 0, plantZ], [plantX, 0.34, plantZ], 0.12, 0.18, white),
      taperedPrism([plantX, 0.34, plantZ], [plantX, 0.37, plantZ], 0.18, 0.18, white),
      taperedPrism([plantX, 0.37, plantZ], [plantX, 0.78, plantZ], 0.041, 0.028, wood),
      taperedPrism([plantX, 0.61, plantZ], [plantX, 0.81, plantZ], 0.13, 0.22, greenery),
      taperedPrism([plantX, 0.81, plantZ], [plantX, 1.10, plantZ], 0.22, 0.045, greenery),
      taperedPrism([plantX - 0.07, 0.68, plantZ], [plantX - 0.26, 0.89, plantZ + 0.1], 0.10, 0.028, greenery),
      taperedPrism([plantX + 0.06, 0.70, plantZ], [plantX + 0.25, 0.91, plantZ - 0.08], 0.11, 0.027, greenery),
    );
  }

  const statusOptions = [
    { value: 'working', label: '专注办公', kind: 'working', place: '开放工位' },
    { value: 'meeting', label: '会议中', kind: 'meeting', place: '会议室' },
    { value: 'meal', label: '用餐', kind: 'personal', place: '休息区 · 用餐桌' },
    { value: 'rest', label: '休息', kind: 'break', place: '休息区 · 沙发' },
    { value: 'away', label: '暂离', kind: 'personal', place: '暂离场景' },
    { value: 'restroom', label: '暂离', kind: 'personal', place: '暂离场景', option: '卫生间动线（模拟）' },
  ];
  const seats = {
    working: [[-4.3, -2.25, -1], [-4.3, -0.7, -1], [-2.55, -2.25, -1], [-2.55, -0.7, -1]],
    meeting: [[2.5, -1.56, -1], [3.25, -1.56, -1], [4, -3.13, 1], [4, -1.56, -1]],
    meal: [[-2.61, 1.86, 1], [-1.71, 1.86, 1], [-2.61, 3.44, -1], [-1.71, 3.44, -1]],
    rest: [[-5.31, 2.7, -1], [-4.81, 2.7, -1], [-4.31, 2.7, -1], [-3.81, 2.7, -1]],
  };
  const personColors = [
    ['#86a9ff', '#4979ef', '#3455b4'],
    ['#ffcc8f', '#ee9a57', '#c67743'],
    ['#81ebcf', '#3ab99c', '#288570'],
    ['#e2baff', '#b481eb', '#8558bb'],
  ];

  function walkingBoxes(person, position, elapsed) {
    const { xPos, zPos } = position;
    const phase = (elapsed - person.walkStartedAt) * 11;
    const stride = Math.sin(phase) * 0.15;
    const bob = Math.abs(Math.cos(phase)) * 0.035;
    const skin = ['#ffdfc0', '#edb78e', '#cc9779'];
    const hair = ['#6b514d', '#533c42', '#403138'];
    const parts = [
      box(xPos, zPos, 0.58 + bob, 0.30, 0.27, 0.37, person.colors, 0.04),
      box(xPos, zPos, 0.95 + bob, 0.23, 0.22, 0.22, skin, 0.055),
      box(xPos, zPos - 0.025, 1.12 + bob, 0.24, 0.23, 0.08, hair, 0.048),
    ];
    for (const side of [-1, 1]) {
      const shoulderX = xPos + side * 0.17;
      const armZ = zPos - side * stride * 0.85;
      const ankle = [xPos + side * 0.08, 0.08 + Math.max(0, side * Math.cos(phase)) * 0.09, zPos + side * stride];
      parts.push(
        taperedPrism([ankle[0], 0.63 + bob, zPos], ankle, 0.069, 0.048, steel),
        box(ankle[0], ankle[2] + 0.04, ankle[1] - 0.08, 0.115, 0.19, 0.08, steel, 0.025),
        taperedPrism([shoulderX, 0.88 + bob, zPos], [shoulderX, 0.61 + bob, armZ], 0.063, 0.042, person.colors),
        box(shoulderX, armZ, 0.545 + bob, 0.082, 0.089, 0.09, skin, 0.023),
      );
    }
    return parts;
  }

  function figureAt(person, elapsed) {
    if (person.status === 'away') return null;
    if (person.status === 'restroom') {
      const progress = (elapsed - person.walkStartedAt) / restroom.walkSeconds;
      if (progress >= 1) return null;
      return {
        person,
        xPos: restroom.xPos,
        zPos: restroom.approachZ + progress * (restroom.doorZ - restroom.approachZ),
      };
    }
    const [xPos, zPos, direction] = seats[person.status][person.index];
    return { person, xPos, zPos, direction };
  }

  function personBoxes(person, position, elapsed) {
    const { xPos, zPos, direction } = position;
    const phase = elapsed + person.index * 0.63;
    const resting = person.status === 'rest';
    const seat = resting ? 0.37 : person.status === 'meeting' ? 0.5 : 0.45;
    const bob = resting ? Math.sin(phase * 2) * 0.012 : 0;
    const skin = ['#ffdfc0', '#edb78e', '#cc9779'];
    const hair = ['#6b514d', '#533c42', '#403138'];
    const parts = [];
    function part(x, forward, bottom, width, length, height, colors, corner = 0) {
      parts.push(box(xPos + x, zPos + forward * direction, bottom, width, length, height, colors, corner));
    }
    function joint(x, elevation, forward) {
      return [xPos + x, elevation, zPos + forward * direction];
    }
    const lean = resting ? -0.07 : 0;
    part(0, lean, seat + bob, 0.3, 0.25, 0.35, person.colors, 0.05);
    part(0, lean, seat + 0.33 + bob, 0.11, 0.11, 0.075, skin, 0.025);
    part(0, lean, seat + 0.37 + bob, 0.23, 0.22, 0.21, skin, 0.055);
    part(0, lean - 0.025, seat + 0.53 + bob, 0.24, 0.23, 0.08, hair, 0.048);
    for (const side of [-1, 1]) {
      part(side * 0.08, 0.13, seat - 0.08, 0.12, 0.32, 0.12, steel);
      part(side * 0.08, 0.25, 0.05, 0.12, 0.12, seat - 0.04, steel);
      part(side * 0.08, 0.29, 0, 0.12, 0.19, 0.085, steel, 0.026);
      let handX = side * 0.12;
      let reach = 0.35;
      let handY = 0.84;
      if (person.status === 'working') {
        reach = 0.46;
        handY += Math.sin(phase * 13 + side * 1.5) * 0.025;
      } else if (person.status === 'meeting') {
        const gesture = side > 0 ? (1 + Math.sin(phase * 3)) / 2 : 0;
        handX += side * gesture * 0.19;
        reach += gesture * 0.06;
        handY += gesture * 0.24;
      } else if (person.status === 'meal' && side > 0) {
        const bite = ((1 + Math.sin(phase * 2.7)) / 2) ** 2;
        handX -= bite * 0.05;
        reach = 0.39 - bite * 0.23;
        handY = 0.77 + bite * 0.22;
        part(handX, reach + 0.03, handY + 0.075, 0.06, 0.07, 0.05, meal);
      } else if (resting) {
        reach = 0.14;
        handY = seat + 0.09 + bob;
      }
      const elbow = joint(side * 0.185, seat + 0.16 + bob, lean + 0.085);
      parts.push(
        taperedPrism(joint(side * 0.14, seat + 0.29 + bob, lean), elbow, 0.062, 0.055, person.colors),
        taperedPrism(elbow, joint(handX, handY + 0.032, reach - 0.045), 0.055, 0.038, person.colors),
      );
      part(handX, reach, handY, 0.087, 0.104, 0.066, skin, 0.021);
    }
    if (person.status === 'meal') {
      part(0, 0.47, 0.73, 0.24, 0.24, 0.03, white);
      part(-0.05, 0.48, 0.76, 0.11, 0.12, 0.04, meal);
    }
    return parts;
  }

  function draw(context, width, height, angle, zoom, people, elapsed) {
    const cosine = Math.cos(angle);
    const sine = Math.sin(angle);
    const compact = width < 480;
    const scale = Math.min(width / (compact ? 15.5 : 14.8), height / 9.5) * zoom;
    const pitch = 0.58;
    const lift = Math.sqrt(1 - pitch ** 2);
    const project = ([xPos, elevation, zPos]) => {
      const depth = xPos * sine + zPos * cosine;
      return [width / 2 + (xPos * cosine - zPos * sine) * scale,
        height / 2 + (compact ? 8 : 0) + (depth * pitch - elevation * lift) * scale,
        depth * lift + elevation * pitch];
    };
    const paint = (points, color) => {
      context.beginPath();
      points.forEach(([screenX, screenY], index) => {
        if (index === 0) context.moveTo(screenX, screenY);
        else context.lineTo(screenX, screenY);
      });
      context.closePath();
      context.fillStyle = color;
      context.fill();
    };
    const quad = (left, back, right, front, elevation = 0) => [
      [left, elevation, back], [right, elevation, back], [right, elevation, front], [left, elevation, front],
    ];
    const faces = [];
    function face(points, color) {
      const depth = points.reduce((sum, point) => sum + point[2], 0) / points.length;
      faces.push({ points, color, depth });
    }
    function addRings(lower, upper, sides) {
      const low = lower.map(project);
      const high = upper.map(project);
      function visible(points, color) {
        let area = 0;
        points.forEach(([x, y], index) => {
          const [nextX, nextY] = points[(index + 1) % points.length];
          area += x * nextY - y * nextX;
        });
        if (area > 0.0001) face(points, color);
      }
      for (let index = 0; index < low.length; index += 1) {
        const next = (index + 1) % low.length;
        const dx = lower[next][0] - lower[index][0];
        const dz = lower[next][2] - lower[index][2];
        visible([low[index], low[next], high[next], high[index]], Math.abs(dx) >= Math.abs(dz) ? sides[1] : sides[2]);
      }
      visible(high, sides[0]);
      visible(low.slice().reverse(), sides[2]);
    }

    function addBox(object) {
      const { xPos, zPos, width: boxWidth, length, bottom, height: boxHeight, sides, corner } = object;
      const left = xPos - boxWidth / 2;
      const right = xPos + boxWidth / 2;
      const back = zPos - length / 2;
      const front = zPos + length / 2;
      if (corner) {
        const c = Math.min(corner, boxWidth * 0.45, length * 0.45);
        const ring = (y) => [
          [left + c, y, back], [right - c, y, back], [right, y, back + c], [right, y, front - c],
          [right - c, y, front], [left + c, y, front], [left, y, front - c], [left, y, back + c],
        ];
        addRings(ring(bottom), ring(bottom + boxHeight), sides);
        return;
      }
      const lower = quad(left, back, right, front, bottom).map(project);
      const upper = quad(left, back, right, front, bottom + boxHeight).map(project);
      const zSide = cosine >= 0 ? [2, 3] : [0, 1];
      const xSide = sine >= 0 ? [1, 2] : [3, 0];
      for (const [[start, end], color] of [[zSide, sides[1]], [xSide, sides[2]]]) {
        face([lower[start], lower[end], upper[end], upper[start]], color);
      }
      face(upper, sides[0]);
    }

    function addModelPart(part) {
      if (!part.from) {
        addBox(part);
        return;
      }
      const { from, to, fromRadius, toRadius, sides } = part;
      const dx = to[0] - from[0];
      const dy = to[1] - from[1];
      const dz = to[2] - from[2];
      const length = Math.hypot(dx, dy, dz);
      const horizontal = Math.hypot(dx, dz);
      const ux = horizontal > 0.0001 ? dz / horizontal : 1;
      const uz = horizontal > 0.0001 ? -dx / horizontal : 0;
      const vx = -uz * dy / length;
      const vy = (uz * dx - ux * dz) / length;
      const vz = ux * dy / length;
      function ring([x, y, z], radius) {
        return Array.from({ length: 8 }, (_, index) => {
          const turn = (index + 0.5) * Math.PI / 4;
          const a = radius * Math.cos(turn);
          const b = radius * Math.sin(turn);
          return [x + ux * a + vx * b, y + vy * b, z + uz * a + vz * b];
        });
      }
      addRings(ring(from, fromRadius), ring(to, toRadius), sides);
    }

    context.clearRect(0, 0, width, height);
    context.save();
    context.shadowColor = '#020d16b3';
    context.shadowBlur = 28;
    context.shadowOffsetY = 11;
    paint(quad(-6.14, -4.14, 6.14, 4.14, -0.39).map(project), '#335263');
    context.restore();
    addBox(box(0, 0, -0.46, 12.36, 8.36, 0.16, ['#7897a9', '#4c6f83', '#365569']));
    addBox(box(0, 0, -0.30, 12.28, 8.28, 0.29, ['#f1f5f7', '#a2b9c8', '#829daf']));
    faces.sort((first, second) => first.depth - second.depth);
    faces.forEach(({ points, color }) => paint(points, color));
    faces.length = 0;
    for (const [left, back, right, front, color] of floor) {
      paint(quad(left + 0.035, back + 0.035, right - 0.035, front - 0.035).map(project), color);
    }
    for (const [left, back, right, front, color] of floorDetails) {
      paint(quad(left, back, right, front).map(project), color);
    }
    const figures = people.map((person) => figureAt(person, elapsed)).filter(Boolean);
    const groundFurniture = furniture.flatMap((part) => {
      if (part.bottom === 0) return [part];
      if (part.from?.[1] === 0) {
        const [xPos, , zPos] = part.from;
        const size = part.toRadius * 2;
        return [{ xPos, zPos, width: size, length: size }];
      }
      return [];
    });
    const shadows = figures.concat(groundFurniture);
    for (const shadow of shadows) {
      const sizeX = (shadow.width || 0.44) / 2 + 0.07;
      const sizeZ = (shadow.length || 0.44) / 2 + 0.06;
      const points = Array.from({ length: 16 }, (_, index) => {
        const turn = index * Math.PI / 8;
        return project([shadow.xPos + Math.cos(turn) * sizeX, 0, shadow.zPos + Math.sin(turn) * sizeZ]);
      });
      paint(points, '#28405e1a');
    }
    furniture.forEach(addModelPart);
    for (const figure of figures) {
      const build = figure.person.status === 'restroom' ? walkingBoxes : personBoxes;
      build(figure.person, figure, elapsed).forEach(addModelPart);
    }
    faces.sort((first, second) => first.depth - second.depth);
    faces.forEach(({ points, color }) => paint(points, color));
    context.font = '600 11px system-ui, sans-serif';
    context.textAlign = 'left';
    context.textBaseline = 'middle';
    const labels = [];
    for (const [label, xPos, zPos, elevation, color] of zoneLabels) {
      const [x, y] = project([xPos, elevation, zPos]);
      const labelWidth = Math.ceil(context.measureText(label).width) + 29;
      const left = x - labelWidth / 2;
      if (left < 4 || left + labelWidth > width - 4 || y < 37 || y > height - 18) continue;
      if (labels.some((placed) => Math.abs(placed.y - y) < 24
        && left < placed.right + 6 && left + labelWidth > placed.left - 6)) continue;
      labels.push({ left, right: left + labelWidth, y });
      context.fillStyle = '#142a3bf2';
      context.beginPath();
      context.roundRect(left, y - 20, labelWidth, 21, 6);
      context.fill();
      context.fillStyle = color;
      context.beginPath();
      context.arc(left + 10, y - 9.5, 3, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = '#f5f9fc';
      context.fillText(label, left + 18, y - 9.5);
    }
    return project;
  }

  function mount(root, { state = null, refresh = null, canReadApprovals = true, canReadGovernance = true, monitor = null } = {}) {
    const scene = document.createElement('section');
    scene.className = 'office-scene';
    scene.innerHTML = `
      <div class="office-stage">
        <canvas tabindex="0" aria-label="可旋转的三维办公楼层" aria-describedby="office-controls-help"></canvas>
        <section class="office-security-layer" aria-label="安全态势叠加">
          ${canReadGovernance
    ? '<a class="office-security-indicator" data-security-indicator href="#/governance" role="status">正在读取安全态势…</a>'
    : '<div class="office-security-indicator" data-security-indicator role="status">正在读取安全态势…</div>'}
          ${canReadApprovals
    ? '<a class="office-security-link" href="#/approvals">待审批 <strong data-security-approvals>—</strong></a>'
    : '<span class="office-security-link disabled" aria-disabled="true">待审批 <strong data-security-approvals>—</strong></span>'}
          <a class="office-security-link" href="#/device">设备待确认 <strong data-security-challenges>—</strong></a>
        </section>
        <div class="office-monitor-layer" data-monitor-layer hidden aria-label="监控设备与告警标记"></div>
        <p class="office-unavailable" hidden>当前浏览器无法绘制三维办公场景。</p>
        <ul class="office-legend" aria-label="办公区域">${floor.filter((area) => area[5]).map((area) => `<li>${area[5]}</li>`).join('')}</ul>
      </div>
      <section class="office-roster" aria-live="polite" aria-label="场景模拟员工工作状态">
        <div class="office-roster-head"><h2>员工工作状态</h2><span>场景状态 · 仅用于楼层展示</span></div>
        <ul class="office-employee-list"></ul>
      </section>
      <div class="office-toolbar">
        <div class="btn-row" aria-label="场景控制">
          <button class="btn" type="button" data-office="play">暂停动作</button>
          <button class="btn ghost" type="button" data-office="particles" aria-pressed="true">粒子特效</button>
          <button class="btn ghost" type="button" data-office="left" aria-label="向左旋转">↶</button>
          <button class="btn ghost" type="button" data-office="right" aria-label="向右旋转">↷</button>
          <button class="btn ghost" type="button" data-office="out" aria-label="缩小">−</button>
          <button class="btn ghost" type="button" data-office="in" aria-label="放大">＋</button>
          <button class="btn ghost" type="button" data-office="reset">重置视角</button>
        </div>
        <p id="office-controls-help">拖动旋转，方向键和 ＋／− 调整视角，点击或按回车触发粒子。</p>
      </div>`;
    root.append(scene);
    const canvas = scene.querySelector('canvas');
    const context = canvas.getContext('2d');
    if (!context) {
      canvas.hidden = true;
      scene.querySelector('.office-unavailable').hidden = false;
      scene.querySelector('.office-toolbar').hidden = true;
      return;
    }

    const play = scene.querySelector('[data-office="play"]');
    const particleButton = scene.querySelector('[data-office="particles"]');
    const employeeList = scene.querySelector('.office-employee-list');
    const people = personColors.map((colors, index) => ({
      colors, index, name: `员工 ${String(index + 1).padStart(2, '0')}`, status: statusOptions[index].value,
    }));
    let playing = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let effectsEnabled = playing;
    let particles = [];
    let trailTime = -Infinity;
    let angle = initialAngle;
    let zoom = 1;
    let elapsed = 0;
    let previous = null;
    let frame = 0;
    let drag = null;
    let securityTimer = null;
    const securityIndicator = scene.querySelector('[data-security-indicator]');
    const monitorLayer = scene.querySelector('[data-monitor-layer]');
    const monitorEnabled = !!(monitor && monitor.enabled);
    let monitorMarkers = [];
    let monitorTimer = null;

    function buildMonitorMarkers(markers) {
      if (!monitorLayer) return;
      monitorLayer.hidden = !monitorEnabled || !markers.length;
      monitorLayer.replaceChildren();
      for (const marker of markers) {
        const button = document.createElement('button');
        button.type = 'button';
        const alerting = marker.status === 'alarm' || marker.status === 'offline' || marker.kind === 'event';
        button.className = 'office-monitor-marker kind-' + marker.kind + (alerting ? ' alert' : ' ok');
        button.setAttribute('data-scene-marker', marker.key);
        button.setAttribute('data-scene-kind', marker.kind);
        button.setAttribute('data-scene-status', marker.status || '');
        button.setAttribute('data-scene-href', marker.href || '');
        button.setAttribute('aria-label', marker.text || marker.label || '监控标记');
        button.title = marker.text || marker.label || '';
        button.textContent = marker.kind === 'camera' ? '◉' : marker.kind === 'sensor' ? '◈' : marker.kind === 'door' ? '▣' : '⚠';
        monitorLayer.append(button);
      }
    }

    function positionMonitorMarkers(project) {
      if (!monitorEnabled || !monitorLayer || monitorLayer.hidden) return;
      for (const marker of monitorMarkers) {
        const node = monitorLayer.querySelector('[data-scene-marker="' + marker.key + '"]');
        if (!node) continue;
        const point = project([marker.x, marker.elevation || 0.3, marker.z]);
        node.style.left = Math.round(point[0]) + 'px';
        node.style.top = Math.round(point[1]) + 'px';
      }
    }

    async function refreshMonitor() {
      if (!monitorEnabled || !scene.isConnected) return;
      if (!window.API || typeof window.API.post !== 'function') return;
      try {
        const result = await window.API.post('/api/monitor', { action: 'scene' });
        if (!scene.isConnected) return;
        monitorMarkers = Array.isArray(result.markers) ? result.markers : [];
        buildMonitorMarkers(monitorMarkers);
        render();
      } catch { /* 无监控权限或加载失败时不显示标记，不影响三维场景 */ }
    }

    function updateSecurity(nextState) {
      const risk = nextState && nextState.risk;
      const counts = nextState && nextState.counts;
      const pending = nextState && nextState.device && nextState.device.pending;
      if (!risk || !counts || !Array.isArray(pending)) {
        securityIndicator.textContent = '安全态势暂不可用';
        securityIndicator.className = 'office-security-indicator unavailable';
        scene.querySelector('[data-security-approvals]').textContent = '—';
        scene.querySelector('[data-security-challenges]').textContent = '—';
        return;
      }
      securityIndicator.textContent = risk.frozen ? '风险冻结 · 需要复核' : '风险态势正常';
      securityIndicator.className = `office-security-indicator ${risk.frozen ? 'alert' : 'clear'}`;
      scene.querySelector('[data-security-approvals]').textContent = String(counts.pendingOperations || 0);
      scene.querySelector('[data-security-challenges]').textContent = String(pending.length);
    }

    async function refreshSecurity() {
      if (typeof refresh !== 'function') return;
      try {
        const nextState = await refresh();
        if (!scene.isConnected) return;
        updateSecurity(nextState);
      } catch {
        if (scene.isConnected) updateSecurity(null);
      }
    }

    function updateEmployee(person) {
      const status = statusOptions.find(({ value }) => value === person.status);
      const row = employeeList.children[person.index];
      const badge = row.querySelector('.office-status');
      row.querySelector('.office-employee-info > span').textContent = status.place;
      badge.textContent = status.label;
      badge.className = `office-status office-status-${status.kind}`;
      row.querySelector('select').value = person.status;
    }

    function buildRoster() {
      employeeList.innerHTML = people.map((person, index) => `<li class="office-employee">
        <span class="office-employee-dot" data-employee-color="${person.colors[1]}"></span>
        <span class="office-employee-info"><strong>${person.name}</strong><span></span></span>
        <span class="office-status"></span>
        <label class="office-status-control"><span class="sr-only">${person.name} 的场景状态</span>
          <select data-office-employee="${index}" aria-label="设置${person.name}的场景状态">
            ${statusOptions.map((option) => `<option value="${option.value}">${option.option || option.label}</option>`).join('')}
          </select>
        </label>
      </li>`).join('');
      // CSP 禁止内联 style：颜色通过 CSSOM 赋值
      employeeList.querySelectorAll('[data-employee-color]').forEach((dot) => {
        dot.style.setProperty('--employee-color', dot.dataset.employeeColor);
      });
    }

    function render() {
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (!width || !height) return;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const pixelWidth = Math.round(width * ratio);
      const pixelHeight = Math.round(height * ratio);
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      const project = draw(context, width, height, angle, zoom, people, elapsed);
      if (typeof project === 'function') positionMonitorMarkers(project);
      for (const particle of particles) {
        const opacity = 1 - particle.age / particle.lifetime;
        const screenX = particle.originX + particle.velocityX * particle.age;
        const screenY = particle.originY + particle.velocityY * particle.age;
        const radius = particle.radius * (0.55 + opacity * 0.45);
        context.fillStyle = particle.color;
        context.globalAlpha = opacity * 0.22;
        context.beginPath();
        context.arc(screenX, screenY, radius * 2.6, 0, Math.PI * 2);
        context.fill();
        context.globalAlpha = opacity * 0.95;
        context.beginPath();
        context.arc(screenX, screenY, radius, 0, Math.PI * 2);
        context.fill();
      }
      context.globalAlpha = 1;
    }

    function animate(now) {
      frame = 0;
      if (!scene.isConnected) return;
      const step = previous === null ? 0 : Math.min((now - previous) / 1000, 0.05);
      if (playing) elapsed += step;
      previous = now;
      for (const particle of particles) particle.age += step;
      particles = particles.filter((particle) => particle.age < particle.lifetime);
      render();
      syncFrame();
    }

    function syncFrame() {
      if (playing || particles.length) {
        if (!frame) frame = requestAnimationFrame(animate);
      } else {
        cancelAnimationFrame(frame);
        frame = 0;
        previous = null;
      }
    }

    function emitParticles(originX, originY, burst) {
      if (!effectsEnabled) return;
      const count = burst ? 24 : 3;
      const baseAngle = Math.random() * Math.PI * 2;
      for (let index = 0; index < count; index += 1) {
        const direction = baseAngle + index / count * Math.PI * 2;
        const speed = burst ? 45 + Math.random() * 135 : 12 + Math.random() * 32;
        particles.push({
          originX, originY,
          velocityX: Math.cos(direction) * speed,
          velocityY: Math.sin(direction) * speed,
          color: particleColors[index % particleColors.length],
          radius: 1.1 + Math.random() * 1.9,
          age: 0,
          lifetime: burst ? 0.4 + Math.random() * 0.38 : 0.28 + Math.random() * 0.25,
        });
      }
      if (particles.length > particleLimit) particles.splice(0, particles.length - particleLimit);
      syncFrame();
    }

    function emitAtPointer(event, burst) {
      const bounds = canvas.getBoundingClientRect();
      emitParticles(event.clientX - bounds.left, event.clientY - bounds.top, burst);
    }

    function control(action) {
      if (action === 'play') {
        playing = !playing;
        play.textContent = playing ? '暂停动作' : '继续动作';
        syncFrame();
      } else if (action === 'particles') {
        effectsEnabled = !effectsEnabled;
        particleButton.setAttribute('aria-pressed', String(effectsEnabled));
        if (!effectsEnabled) particles = [];
        syncFrame();
      } else if (action === 'reset') {
        angle = initialAngle;
        zoom = 1;
      } else if (action === 'left' || action === 'right') {
        angle += action === 'left' ? -0.26 : 0.26;
      } else {
        zoom = Math.max(0.65, Math.min(1.8, zoom + (action === 'in' ? 0.15 : -0.15)));
      }
      render();
    }

    scene.querySelector('.office-toolbar').addEventListener('click', (event) => {
      const button = event.target.closest('button[data-office]');
      if (button) control(button.dataset.office);
    });
    employeeList.addEventListener('change', (event) => {
      const select = event.target.closest('select[data-office-employee]');
      if (!select) return;
      const person = people[Number(select.dataset.officeEmployee)];
      if (!person || !statusOptions.some((option) => option.value === select.value)) return;
      person.status = select.value;
      if (person.status === 'restroom') person.walkStartedAt = elapsed;
      updateEmployee(person);
      render();
    });
    canvas.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        if (!event.repeat) emitParticles(canvas.clientWidth / 2, canvas.clientHeight / 2, true);
        return;
      }
      const action = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'in', ArrowDown: 'out', '+': 'in', '=': 'in', '-': 'out' }[event.key];
      if (!action) return;
      event.preventDefault();
      control(action);
    });
    canvas.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || drag) return;
      drag = { pointer: event.pointerId, startX: event.clientX, startY: event.clientY, angle, moved: false };
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener('pointermove', (event) => {
      if (drag?.pointer === event.pointerId) {
        const shift = event.clientX - drag.startX;
        if (Math.hypot(shift, event.clientY - drag.startY) >= 5) drag.moved = true;
        if (drag.moved) {
          angle = drag.angle + shift * 0.012;
          render();
        }
      }
      if (effectsEnabled && event.pointerType === 'mouse' && event.timeStamp - trailTime >= 32) {
        trailTime = event.timeStamp;
        emitAtPointer(event, false);
      }
    });
    canvas.addEventListener('pointerup', (event) => {
      if (drag?.pointer !== event.pointerId) return;
      if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) {
        emitAtPointer(event, true);
      }
    });
    canvas.addEventListener('lostpointercapture', (event) => {
      if (drag?.pointer === event.pointerId) drag = null;
    });
    const resize = new ResizeObserver(render);
    resize.observe(canvas);
    const detach = new MutationObserver(() => {
      if (scene.isConnected) return;
      resize.disconnect();
      detach.disconnect();
      if (securityTimer !== null) window.clearInterval(securityTimer);
      if (monitorTimer !== null) window.clearInterval(monitorTimer);
      cancelAnimationFrame(frame);
    });
    detach.observe(root, { childList: true });
    play.textContent = playing ? '暂停动作' : '继续动作';
    particleButton.setAttribute('aria-pressed', String(effectsEnabled));
    buildRoster();
    people.forEach(updateEmployee);
    updateSecurity(state);
    refreshSecurity();
    securityTimer = window.setInterval(refreshSecurity, 30_000);
    if (monitorEnabled) {
      refreshMonitor();
      monitorTimer = window.setInterval(refreshMonitor, 20_000);
    }
    if (monitorLayer) monitorLayer.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target.closest('[data-scene-marker]') : null;
      if (!target) return;
      const href = target.getAttribute('data-scene-href');
      if (href) location.hash = href;
    });
    render();
    syncFrame();
  }

  window.OfficeScene = { mount };
})();
