extends SceneTree

var failures: Array[String] = []
var total_paths = 0
var total_walks = 0
var total_ladder_only = 0
var total_samples = 0

func _initialize() -> void:
	call_deferred("_run")

func fail(message: String) -> void:
	failures.append(message)
	printerr("ASSERTION_FAILED: ", message)

func find_extras(node: Node, id: String) -> Node:
	if node.has_meta("extras"):
		var extras = node.get_meta("extras")
		if extras is Dictionary and str(extras.get("id", "")) == id:
			return node
	for child in node.get_children():
		var found = find_extras(child, id)
		if found != null:
			return found
	return null

func find_by_name(node: Node, target: String) -> Node:
	if node.name == target:
		return node
	for child in node.get_children():
		var found = find_by_name(child, target)
		if found != null:
			return found
	return null

func find_by_extras(node: Node, key: String, value: String) -> Node:
	if node.has_meta("extras"):
		var extras = node.get_meta("extras")
		if extras is Dictionary and str(extras.get(key, "")) == value:
			return node
	for child in node.get_children():
		var found = find_by_extras(child, key, value)
		if found != null:
			return found
	return null

# Godot imports a `-colonly` node as a StaticBody3D with a generated node name,
# so identify independent door bodies through their preserved extras instead.
func find_collision_owner(node: Node, key: String, value: String) -> Node:
	if node is StaticBody3D and node.has_meta("extras"):
		var extras = node.get_meta("extras")
		if extras is Dictionary and str(extras.get("kind", "")) == "collision" and str(extras.get(key, "")) == value:
			return node
	for child in node.get_children():
		var found = find_collision_owner(child, key, value)
		if found != null:
			return found
	return null

func collect_nodes_with_kind(node: Node, kind: String, output: Array) -> void:
	if node.has_meta("extras"):
		var extras = node.get_meta("extras")
		if extras is Dictionary and str(extras.get("kind", "")) == kind:
			output.append(node)
	for child in node.get_children():
		collect_nodes_with_kind(child, kind, output)

func collect_engine_nodes(node: Node, bodies: Array, regions: Array) -> void:
	if node is StaticBody3D:
		bodies.append(node)
	if node is NavigationRegion3D:
		regions.append(node)
	for child in node.get_children():
		collect_engine_nodes(child, bodies, regions)

func zone_for_marker(layout: Dictionary, marker: Dictionary) -> Dictionary:
	var position = marker.position
	for zone in layout.zones:
		if int(position.y) != int(zone.floorY):
			continue
		if position.x >= zone.aabb.min.x and position.x < zone.aabb.max.x:
			if position.z >= zone.aabb.min.z and position.z < zone.aabb.max.z:
				return zone
	return {}

# The nav mesh omits ladder/shaft/drop traversal, so only markers the capsule can
# reach by walking are checked. The walk-only reachability is computed by the
# Layout's own strict traversal graph and shipped next to each sample; deriving it
# from connector kinds here was wrong, because a horizontal connector part need
# not join both of its Zones and a bridge landing of a vertical shortcut is not a
# walkable link between them.
func load_walk_reachable_zones(base: String) -> Dictionary:
	var path = "res://samples/" + base + ".navigation.json"
	var parsed = JSON.parse_string(FileAccess.get_file_as_string(path))
	if not parsed is Dictionary or not parsed.get("zones", null) is Array:
		return {}
	var zones = {}
	for zone in parsed.zones:
		zones[str(zone)] = true
	return zones

func walk_path(path: PackedVector3Array, radius: float, height: float) -> Dictionary:
	var body = CharacterBody3D.new()
	body.floor_max_angle = deg_to_rad(45.0)
	var collision_shape = CollisionShape3D.new()
	var capsule = CapsuleShape3D.new()
	capsule.radius = radius
	capsule.height = height
	collision_shape.shape = capsule
	body.add_child(collision_shape)
	root.add_child(body)
	body.global_position = path[0] + Vector3(0, height / 2.0 + 0.05, 0)
	await physics_frame
	var waypoint = 1
	var best = INF
	var stall = 0
	var frames = 0
	while waypoint < path.size() and frames < 6000:
		frames += 1
		var foot = body.global_position - Vector3(0, height / 2.0, 0)
		var target = path[waypoint]
		var flat = Vector3(target.x - foot.x, 0, target.z - foot.z)
		if flat.length() < 0.25 and abs(target.y - foot.y) < 0.6:
			waypoint += 1
			best = INF
			stall = 0
			continue
		var direction = flat.normalized() if flat.length() > 0.001 else Vector3.ZERO
		var velocity = direction * 3.0
		velocity.y = body.velocity.y - 9.8 / 60.0 if not body.is_on_floor() else 0.0
		body.velocity = velocity
		body.move_and_slide()
		await physics_frame
		var distance = Vector3(path[waypoint].x - body.global_position.x, 0, path[waypoint].z - body.global_position.z).length()
		if distance < best - 0.01:
			best = distance
			stall = 0
		else:
			stall += 1
		if stall > 120:
			var stalled_foot = body.global_position - Vector3(0, height / 2.0, 0)
			body.queue_free()
			return {"ok": false, "at": stalled_foot, "next": path[waypoint], "wp": waypoint, "of": path.size()}
		if body.global_position.y < -5:
			body.queue_free()
			return {"ok": false, "fell": true}
	body.queue_free()
	return {"ok": waypoint >= path.size(), "frames": frames}

func verify_extras(instance: Node, layout: Dictionary) -> void:
	for zone in layout.zones:
		var node = find_extras(instance, zone.id)
		if node == null:
			fail("Missing Zone extras " + zone.id)
			continue
		var extras = node.get_meta("extras")
		if str(extras.get("kind", "")) != "zone" or int(extras.get("tier", -1)) != int(zone.tier):
			fail("Incorrect Zone extras " + zone.id)
		var floor_node = find_extras(instance, zone.id + "_floor")
		if floor_node == null or not floor_node is MeshInstance3D:
			fail("Missing Zone floor mesh " + zone.id)
			continue
		if floor_node.get_parent() != node:
			fail("Zone floor hierarchy differs from Layout " + zone.id)
		var bounds = floor_node.global_transform * floor_node.get_aabb()
		var expected = Vector3(
			(zone.aabb.max.x - zone.aabb.min.x) * layout.units.cellSize,
			0,
			(zone.aabb.max.z - zone.aabb.min.z) * layout.units.cellSize
		)
		if abs(bounds.size.x - expected.x) > 0.01 or abs(bounds.size.z - expected.z) > 0.01:
			fail("Zone floor dimensions differ " + zone.id + " actual=" + str(bounds.size) + " expected=" + str(expected))
		if abs(bounds.position.x - zone.aabb.min.x * layout.units.cellSize) > 0.01:
			fail("Zone floor X origin differs " + zone.id)
		if abs(bounds.position.z - zone.aabb.min.z * layout.units.cellSize) > 0.01:
			fail("Zone floor Z origin differs " + zone.id)
	for connector in layout.connectors:
		if connector.kind == "drop":
			# Drops are gameplay links only; they deliberately have no scene entity.
			if find_extras(instance, connector.id) != null:
				fail("Drop Connector must not generate an entity " + connector.id)
			continue
		var node = find_extras(instance, connector.id)
		if node == null:
			fail("Missing Connector extras " + connector.id)
			continue
		var extras = node.get_meta("extras")
		if str(extras.get("kind", "")) != connector.kind:
			fail("Connector kind differs " + connector.id)
		if str(extras.get("from", "")) != connector.from or str(extras.get("to", "")) != connector.to:
			fail("Connector endpoints differ " + connector.id)
		if connector.kind == "ladder" or connector.kind == "shaft":
			if not extras.has("endpoints") or extras.endpoints.size() != 2:
				fail("Vertical Connector lacks world endpoints " + connector.id)

	# One Door_<n> visual and one independent Door_<n>-colonly StaticBody per lock.
	for index in range(layout.locks.size()):
		var lock = layout.locks[index]
		var door_name = "Door_%02d" % (index + 1)
		var door = find_by_name(instance, door_name)
		if door == null or not door is MeshInstance3D:
			fail("Missing Door mesh " + door_name + " for lock " + str(lock.id))
		else:
			var door_extras = door.get_meta("extras")
			if str(door_extras.get("kind", "")) != "door":
				fail("Door kind differs " + door_name)
			if str(door_extras.get("id", "")) != str(lock.id):
				fail("Door id differs " + door_name)
			if str(door_extras.get("lockId", "")) != str(lock.id):
				fail("Door lockId differs " + door_name)
			if str(door_extras.get("keyId", "")) != str(lock.keyId):
				fail("Door keyId differs " + door_name)
			if int(door_extras.get("color", -1)) != int(lock.color):
				fail("Door colour differs " + door_name)
			if str(door_extras.get("connectorId", "")) != str(lock.connectorId):
				fail("Door connectorId differs " + door_name)
			if door_extras.get("gridCells", []).size() != lock.cells.size():
				fail("Door gridCells size differs " + door_name)
		var collision_name = door_name + "-colonly"
		var door_body = find_collision_owner(instance, "lockId", str(lock.id))
		if door_body == null:
			fail("Missing independent door collision " + collision_name)
		else:
			if not door_body is StaticBody3D:
				fail("Door collision is not a StaticBody3D " + collision_name)
			var collision_extras = door_body.get_meta("extras")
			if str(collision_extras.get("kind", "")) != "collision":
				fail("Door collision kind differs " + collision_name)
			if str(collision_extras.get("lockId", "")) != str(lock.id):
				fail("Door collision lockId differs " + collision_name)
			if str(collision_extras.get("keyId", "")) != str(lock.keyId):
				fail("Door collision keyId differs " + collision_name)
			if str(collision_extras.get("connectorId", "")) != str(lock.connectorId):
				fail("Door collision connectorId differs " + collision_name)

	# Shortcut doors derive from the realized connector entrance. Vertical
	# shortcuts can carry one too (their template declares doorCells), and the
	# generated samples emit exactly one door per shortcut connector, so the index
	# must not skip ladder/shaft/drop shortcuts.
	var shortcut_index = 0
	for connector in layout.connectors:
		if not connector.has("shortcut"):
			continue
		shortcut_index += 1
		var door_name = "Door_Shortcut_%02d" % shortcut_index
		var door = find_by_name(instance, door_name)
		if door == null or not door is MeshInstance3D:
			fail("Missing shortcut Door mesh " + door_name + " for " + str(connector.id))
			continue
		var door_extras = door.get_meta("extras")
		if str(door_extras.get("kind", "")) != "door":
			fail("Shortcut Door kind differs " + door_name)
		if str(door_extras.get("connectorId", "")) != str(connector.id):
			fail("Shortcut Door connectorId differs " + door_name)
		if str(door_extras.get("opensFrom", "")) != str(connector.shortcut.opensFrom):
			fail("Shortcut Door opensFrom differs " + door_name)
		var collision_name = door_name + "-colonly"
		var door_body = find_collision_owner(instance, "connectorId", str(connector.id))
		if door_body == null or not door_body is StaticBody3D:
			fail("Missing independent shortcut collision " + collision_name)
			continue
		var collision_extras = door_body.get_meta("extras")
		if str(collision_extras.get("kind", "")) != "collision":
			fail("Shortcut collision kind differs " + collision_name)
		if str(collision_extras.get("connectorId", "")) != str(connector.id):
			fail("Shortcut collision connectorId differs " + collision_name)
		if str(collision_extras.get("opensFrom", "")) != str(connector.shortcut.opensFrom):
			fail("Shortcut collision opensFrom differs " + collision_name)

	var marker_names = {}
	for marker in layout.markers:
		var node = find_extras(instance, marker.id)
		if node == null or not node is Node3D:
			fail("Missing Marker node " + marker.id)
			continue
		if marker_names.has(node.name):
			fail("Duplicate Marker node name " + str(node.name))
		marker_names[node.name] = true
		var extras = node.get_meta("extras")
		if str(extras.get("kind", "")) != marker.kind:
			fail("Marker kind differs " + marker.id)
		if marker.kind == "key" and str(extras.get("keyId", "")) != str(marker.keyId):
			fail("Key Marker keyId differs " + marker.id)
		var expected = Vector3(
			(marker.position.x + 0.5) * layout.units.cellSize,
			marker.position.y * layout.units.layerHeight,
			(marker.position.z + 0.5) * layout.units.cellSize
		)
		if node.global_position.distance_to(expected) > 0.001:
			fail("Marker position differs " + marker.id + " actual=" + str(node.global_position) + " expected=" + str(expected))

	var wall_nodes: Array = []
	collect_nodes_with_kind(instance, "wall", wall_nodes)
	for wall in wall_nodes:
		var wall_extras = wall.get_meta("extras")
		if wall_extras.get("gridCells", []).size() <= 0:
			fail("Wall node has no gridCells " + str(wall.name))
		if not str(wall.name).begins_with("Wall_"):
			fail("Wall node name is not stable " + str(wall.name))

func verify_navigation(instance: Node, layout: Dictionary, filename: String) -> void:
	var entrance = {}
	for marker in layout.markers:
		if marker.kind == "entrance":
			entrance = marker
	if entrance.is_empty():
		fail("Layout has no entrance")
		return
	var entrance_node = find_extras(instance, entrance.id) as Node3D
	var entrance_zone = zone_for_marker(layout, entrance)
	if entrance_node == null or entrance_zone.is_empty():
		fail("Cannot resolve entrance node or Zone")
		return
	var walk_reachable_zones = load_walk_reachable_zones(filename.trim_suffix(".glb"))
	if walk_reachable_zones.is_empty():
		fail("Missing walk reachability expectations " + filename)
		return
	var navigation_map = instance.get_world_3d().navigation_map
	var waited = 0
	while NavigationServer3D.map_get_iteration_id(navigation_map) == 0 and waited < 300:
		await process_frame
		waited += 1
	# Repeated samples reuse one world navigation map; give the newly added region
	# enough physics frames to upload before querying.
	for frame in range(12):
		await physics_frame
	var source = NavigationServer3D.map_get_closest_point(navigation_map, entrance_node.global_position)
	for marker in layout.markers:
		var marker_node = find_extras(instance, marker.id) as Node3D
		var zone = zone_for_marker(layout, marker)
		if marker_node == null or zone.is_empty():
			fail("Cannot resolve marker Zone " + marker.id)
			continue
		if not walk_reachable_zones.has(zone.id):
			total_ladder_only += 1
			print("LADDER_ONLY ", marker.id, " zone=", zone.id)
			continue
		var target = NavigationServer3D.map_get_closest_point(navigation_map, marker_node.global_position)
		var path = NavigationServer3D.map_get_path(navigation_map, source, target, true)
		if path.is_empty():
			fail("Navigation path is empty " + marker.id)
			continue
		var end_error = path[path.size() - 1].distance_to(target)
		if end_error > layout.units.cellSize + 0.001:
			fail("Navigation endpoint error exceeds one cell " + marker.id + " error=" + str(end_error))
			continue
		total_paths += 1
		if marker.kind == "entrance":
			print("NAV_PATH_OK ", marker.id, " points=", path.size(), " endpoint_error=", end_error)
			continue
		var result = await walk_path(path, layout.agent.radius, layout.agent.height)
		await physics_frame
		var snap = target.distance_to(marker_node.global_position)
		if result.ok and snap <= layout.agent.stepHeight + 0.1:
			total_walks += 1
			print("WALK_OK ", marker.id, " points=", path.size(), " frames=", result.frames, " snap=", snap)
		else:
			result["snap"] = snap
			fail("CharacterBody3D did not reach every waypoint for " + filename + " " + marker.id)
			print("WALK_FAIL ", filename, " ", marker.id, " ", JSON.stringify(result))

func verify_sample(filename: String) -> void:
	total_samples += 1
	var base = filename.trim_suffix(".glb")
	var layout = JSON.parse_string(FileAccess.get_file_as_string("res://samples/" + base + ".layout.json"))
	if not layout is Dictionary:
		fail("Invalid Layout JSON " + base)
		return
	var packed = load("res://samples/" + filename) as PackedScene
	if packed == null:
		fail("glTF did not import as PackedScene " + filename)
		return
	var instance = packed.instantiate()
	root.add_child(instance)
	for frame in range(4):
		await physics_frame
	var bodies: Array = []
	var regions: Array = []
	collect_engine_nodes(instance, bodies, regions)
	if bodies.is_empty():
		fail("No StaticBody3D " + filename)
	var collision_faces = 0
	for body in bodies:
		for child in body.get_children():
			if child is CollisionShape3D and child.shape is ConcavePolygonShape3D:
				collision_faces += child.shape.get_faces().size() / 3
	if collision_faces <= 0:
		fail("Collision mesh is empty " + filename)

	# Every lock owns a separate door StaticBody3D; static collision never absorbs them.
	var door_bodies: Array = []
	for body in bodies:
		if not body.has_meta("extras"):
			continue
		var extras = body.get_meta("extras")
		if extras is Dictionary and str(extras.get("kind", "")) == "collision" and (
			extras.has("lockId") or extras.has("connectorId")
		):
			door_bodies.append(body)
	if door_bodies.size() < layout.locks.size():
		fail("Expected at least one independent door body per lock " + filename)
	for lock in layout.locks:
		var matching = 0
		for body in door_bodies:
			if str(body.get_meta("extras").get("lockId", "")) == str(lock.id):
				matching += 1
		if matching != 1:
			fail("Expected exactly one independent door body for " + str(lock.id) + " got " + str(matching))

	if regions.is_empty():
		fail("No NavigationRegion3D " + filename)
	var navigation_vertices = 0
	for region in regions:
		if region.navigation_mesh != null:
			navigation_vertices += region.navigation_mesh.get_vertices().size()
			if region.navigation_mesh.get_polygon_count() <= 0:
				fail("Navigation mesh has no polygons " + filename)
	if navigation_vertices <= 0:
		fail("Navigation mesh is empty " + filename)
	verify_extras(instance, layout)
	# The nav mesh intentionally includes lock/shortcut openings so it never marks
	# them as permanent breaks. This acceptance run has no key AI, so it emulates
	# reaching the end of progression by opening every door before walking paths.
	for body in door_bodies:
		body.collision_layer = 0
		body.collision_mask = 0
	if not regions.is_empty() and navigation_vertices > 0:
		await verify_navigation(instance, layout, filename)
	print("GODOT_SAMPLE_OK ", filename, " bodies=", bodies.size(), " collision_triangles=", collision_faces, " regions=", regions.size(), " nav_vertices=", navigation_vertices)
	instance.queue_free()
	await process_frame
	await physics_frame

func _run() -> void:
	var files = DirAccess.get_files_at("res://samples")
	files.sort()
	for filename in files:
		if filename.ends_with(".glb"):
			await verify_sample(filename)
	if total_samples < 10:
		fail("Expected at least 10 samples, got " + str(total_samples))
	var summary = {
		"samples": total_samples,
		"navigation_paths": total_paths,
		"walked_paths": total_walks,
		"ladder_only": total_ladder_only,
		"failures": failures,
		"godot": Engine.get_version_info().string,
	}
	print("GODOT_ACCEPTANCE ", JSON.stringify(summary))
	quit(0 if failures.is_empty() else 1)
