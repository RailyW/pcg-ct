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

func reachable_without_vertical(layout: Dictionary, entrance_zone: String, target_zone: String) -> bool:
	var visited = {entrance_zone: true}
	var queue = [entrance_zone]
	var index = 0
	while index < queue.size():
		var current = queue[index]
		index += 1
		for connector in layout.connectors:
			if connector.kind == "ladder" or connector.kind == "shaft":
				continue
			var next = ""
			if connector.from == current:
				next = connector.to
			elif connector.to == current:
				next = connector.from
			if next != "" and not visited.has(next):
				visited[next] = true
				queue.append(next)
	return visited.has(target_zone)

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
	for marker in layout.markers:
		var node = find_extras(instance, marker.id)
		if node == null or not node is Node3D:
			fail("Missing Marker node " + marker.id)
			continue
		var extras = node.get_meta("extras")
		if str(extras.get("kind", "")) != marker.kind:
			fail("Marker kind differs " + marker.id)
		var expected = Vector3(
			(marker.position.x + 0.5) * layout.units.cellSize,
			marker.position.y * layout.units.layerHeight,
			(marker.position.z + 0.5) * layout.units.cellSize
		)
		if node.global_position.distance_to(expected) > 0.001:
			fail("Marker position differs " + marker.id + " actual=" + str(node.global_position) + " expected=" + str(expected))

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
	var navigation_map = instance.get_world_3d().navigation_map
	var waited = 0
	while NavigationServer3D.map_get_iteration_id(navigation_map) == 0 and waited < 300:
		await process_frame
		waited += 1
	for frame in range(3):
		await physics_frame
	var source = NavigationServer3D.map_get_closest_point(navigation_map, entrance_node.global_position)
	for marker in layout.markers:
		var marker_node = find_extras(instance, marker.id) as Node3D
		var zone = zone_for_marker(layout, marker)
		if marker_node == null or zone.is_empty():
			fail("Cannot resolve marker Zone " + marker.id)
			continue
		if not reachable_without_vertical(layout, entrance_zone.id, zone.id):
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
