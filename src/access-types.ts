/* Copyright(C) 2020-2025, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * access-types.ts: Interface and type definitions for UniFi Access.
 */

// HBUA reserved names.
export enum AccessReservedNames {

  // Manage our contact sensor types.
  CONTACT_DPS = "ContactSensor.DPS",
  CONTACT_GATE_POSITION = "ContactSensor.GatePosition",
  CONTACT_SIDE_DOOR_POSITION = "ContactSensor.SideDoorPosition",

  // Manage our lock types.
  LOCK_SIDE_DOOR = "LockMechanism.SideDoor",

  // Manage our switch types.
  SWITCH_DOORBELL_TRIGGER = "DoorbellTrigger",
  SWITCH_GATE_TRIGGER = "GateTrigger",
  SWITCH_LOCK_TRIGGER = "LockTrigger",
  SWITCH_MOTION_SENSOR = "MotionSensorSwitch",
  SWITCH_MOTION_TRIGGER = "MotionSensorTrigger",
  SWITCH_SIDE_DOOR_LOCK_TRIGGER = "SideDoorLockTrigger"
}