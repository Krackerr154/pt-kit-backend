from mock_server import VirtualESP32


def test_virtual_device_status_matches_production_freshness_contract():
    device = VirtualESP32()
    offline = device.status_payload()
    assert offline.get("device") == {
        "connected": False,
        "last_seen_at": None,
        "age_seconds": None,
    }
    assert offline["recent_data"] == []

    device.set_connected(True)
    online = device.status_payload()
    assert online["device"]["connected"] is True
    assert online["device"]["last_seen_at"] > 0
    assert online["device"]["age_seconds"] == 0
    assert len(online["recent_data"]) == 1

    device.set_connected(False)
    assert device.status_payload()["device"]["connected"] is False
